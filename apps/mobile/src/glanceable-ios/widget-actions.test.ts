/* eslint-disable max-lines -- one cohesive sweep suite sharing the expo-widgets mock harness */
import { mockComponent, mockModifier } from './swift-ui-test-utils';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGlanceableSnapshot,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

import { _setLastGlanceableSnapshotForTests } from '@/lib/glanceable/persist';
import { getSurfaceExtras, setSurfaceExtras } from '@/lib/glanceable/surface-extras';

import { type UserInteractionEvent } from 'expo-widgets';

import { WIDGET_NAME } from './active-agents-widget';
import { _resetIosSinkForTests } from './ios-sink';
import {
  PENDING_ACTION_TTL_MS,
  pendingActionForEvent,
  pendingActionOf,
  registerWidgetActionHandling,
  runPendingWidgetActions,
} from './widget-actions';

// The widget surfaces are unreachable under vitest: the swift-ui primitives are
// recording stubs, react-native is stubbed, and expo-widgets' factories are
// stubs with a controllable timeline — so the sweep is the real logic under
// test. The layout has its own suite in active-agents-widget.test.ts.
const widgetState = vi.hoisted(() => ({
  timeline: [] as { date: Date; props: Record<string, unknown> }[],
  timelineReads: 0,
  snapshots: [] as unknown[],
  listeners: [] as ((event: { source: string; target: string; timestamp: number }) => void)[],
  removals: 0,
  /**
   * When set, the next timeline read resolves only once it is released,
   * modelling a native read still in flight when the running pass ends.
   */
  timelineReadGate: null as Promise<unknown> | null,
}));

vi.mock('expo-widgets', () => ({
  widgetsDirectory: 'file:///app-group/ExpoWidgets/',
  createWidget: () => ({
    updateSnapshot: (props: Record<string, unknown>) => {
      widgetState.snapshots.push(props);
      widgetState.timeline = [{ date: new Date(), props }];
    },
    updateTimeline: (entries: { date: Date; props: Record<string, unknown> }[]) => {
      widgetState.timeline = entries;
    },
    getTimeline: async () => {
      widgetState.timelineReads += 1;
      // The read answers with the timeline as of the read, never with the
      // writes that land while a held read waits.
      const timeline = widgetState.timeline;
      const gate = widgetState.timelineReadGate;
      if (gate !== null) {
        widgetState.timelineReadGate = null;
        await gate;
      }
      return timeline;
    },
    reload: () => undefined,
  }),
  addUserInteractionListener: (
    listener: (event: { source: string; target: string; timestamp: number }) => void
  ) => {
    widgetState.listeners.push(listener);
    return {
      remove: () => {
        widgetState.removals += 1;
      },
    };
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  PlatformColor: (name: string) => name,
  Image: () => null,
  Linking: { openURL: mocks.linkingOpenURL },
}));

vi.mock('@expo/ui/swift-ui', () => ({
  Button: mockComponent('Button'),
  HStack: mockComponent('HStack'),
  Image: mockComponent('Image'),
  Spacer: mockComponent('Spacer'),
  Text: mockComponent('Text'),
  VStack: mockComponent('VStack'),
}));

vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityElement: mockModifier('accessibilityElement'),
  accessibilityLabel: mockModifier('accessibilityLabel'),
  allowsTightening: mockModifier('allowsTightening'),
  buttonStyle: mockModifier('buttonStyle'),
  containerBackground: mockModifier('containerBackground'),
  controlSize: mockModifier('controlSize'),
  cornerRadius: mockModifier('cornerRadius'),
  environment: mockModifier('environment'),
  font: mockModifier('font'),
  foregroundStyle: mockModifier('foregroundStyle'),
  frame: mockModifier('frame'),
  layoutPriority: mockModifier('layoutPriority'),
  lineLimit: mockModifier('lineLimit'),
  minimumScaleFactor: mockModifier('minimumScaleFactor'),
  monospacedDigit: mockModifier('monospacedDigit'),
  multilineTextAlignment: mockModifier('multilineTextAlignment'),
  resizable: mockModifier('resizable'),
  widgetURL: mockModifier('widgetURL'),
}));

const mocks = vi.hoisted(() => ({
  runWidgetApprove: vi.fn<() => Promise<{ kind: string }>>(),
  linkingOpenURL: vi.fn<() => Promise<void>>(),
  lastSnapshot: null as GlanceableAgentsSnapshot | null,
}));

const clearRefresh = vi.hoisted(() => {
  let releasePending: (() => void) | null = null;
  const listeners = new Set<() => void>();
  return {
    calls: 0,
    hold: false,
    listeners,
    release(): void {
      releasePending?.();
      releasePending = null;
    },
    finish(): void {
      for (const listener of listeners) {
        listener();
      }
    },
    awaitPending(): Promise<void> {
      return new Promise<void>(resolve => {
        releasePending = resolve;
      });
    },
  };
});

vi.mock('@/lib/glanceable/widget-actions', () => ({
  runWidgetApprove: mocks.runWidgetApprove,
}));
vi.mock('@/lib/glanceable/home-widget-refresh', () => ({
  clearHomeWidgetRefresh: async () => {
    clearRefresh.calls += 1;
    if (clearRefresh.hold) {
      await clearRefresh.awaitPending();
    }
    clearRefresh.finish();
  },
  subscribeHomeWidgetRefreshCleared: (listener: () => void) => {
    clearRefresh.listeners.add(listener);
    return () => {
      clearRefresh.listeners.delete(listener);
    };
  },
}));
vi.mock('@/lib/glanceable/persist', () => ({
  getLastGlanceableSnapshot: () => mocks.lastSnapshot,
  getGlanceableSnapshotForSignedInScope: () => mocks.lastSnapshot,
  isGlanceableRestoreSettled: () => true,
  isGlanceableRestoreUnavailable: () => false,
  restorePersistedGlanceable: () => Promise.resolve(undefined),
  whenGlanceableRestoresSettle: () => Promise.resolve(undefined),
  _resetGlanceablePersistForTests: () => {
    mocks.lastSnapshot = null;
  },
  _setLastGlanceableSnapshotForTests: (snapshot: GlanceableAgentsSnapshot | null) => {
    mocks.lastSnapshot = snapshot;
  },
}));
vi.mock('@/i18n', () => ({ i18n: { on: vi.fn(), t: (key: string) => key } }));

const NOW = 1_750_000_000_000;

function snapshotFor(sessions: { status: string }[], now = NOW): GlanceableAgentsSnapshot {
  return buildGlanceableSnapshot({
    sessions,
    userId: 'u1',
    organizationId: null,
    now,
  });
}

const APPROVAL_KEY = 'a'.repeat(64);

// ── marker mapping ──────────────────────────────────────────────────────────

describe('pendingActionOf', () => {
  it('reads the two press markers', () => {
    expect(pendingActionOf({ pendingAction: 'approve' })).toBe('approve');
    expect(pendingActionOf({ pendingAction: 'new-agent' })).toBe('new-agent');
  });

  it('reads nothing from props without a usable marker', () => {
    expect(pendingActionOf({})).toBeNull();
    // The marker comparison whitelists the two actions: a props object with an
    // absent or foreign marker names no action.
    expect(pendingActionOf({ pendingAction: undefined })).toBeNull();
    expect(pendingActionOf(null)).toBeNull();
    expect(pendingActionOf(undefined)).toBeNull();
  });

  it('keeps a carried marker inside the TTL and refuses one past it', () => {
    // The first rebuild records the press; a marker read straight after the
    // press carries no time yet and is never refused for age.
    expect(pendingActionOf({ pendingAction: 'new-agent' }, NOW)).toBe('new-agent');
    expect(
      pendingActionOf(
        { pendingAction: 'approve', pendingActionAt: NOW - PENDING_ACTION_TTL_MS },
        NOW
      )
    ).toBe('approve');
    expect(
      pendingActionOf(
        { pendingAction: 'approve', pendingActionAt: NOW - PENDING_ACTION_TTL_MS - 1 },
        NOW
      )
    ).toBeNull();
  });
});

describe('pendingActionForEvent', () => {
  const event = (): UserInteractionEvent => ({
    source: WIDGET_NAME,
    target: '__expo_widgets_target_0',
    timestamp: NOW,
    type: 'ExpoWidgetsUserInteraction',
  });

  it('maps the pressed entry through its pendingAction marker', () => {
    expect(
      pendingActionForEvent(event(), [{ props: { primaryCount: 1, pendingAction: 'approve' } }])
    ).toBe('approve');
  });

  it('ignores another widget kind or Live Activity source', () => {
    expect(
      pendingActionForEvent({ ...event(), source: 'ActiveAgentsLiveActivity' }, [
        { props: { pendingAction: 'approve' } },
      ])
    ).toBeNull();
  });

  it('maps nothing when no entry still carries a marker', () => {
    expect(pendingActionForEvent(event(), [{ props: { primaryCount: 1 } }])).toBeNull();
    expect(pendingActionForEvent(event(), [])).toBeNull();
  });

  it('ignores a carried marker past its TTL', () => {
    expect(
      pendingActionForEvent(event(), [
        {
          props: {
            pendingAction: 'new-agent',
            pendingActionAt: Date.now() - PENDING_ACTION_TTL_MS - 1,
          },
        },
      ])
    ).toBeNull();
  });
});

// ── the sweep ───────────────────────────────────────────────────────────────

describe('runPendingWidgetActions', () => {
  beforeEach(() => {
    widgetState.timeline = [];
    widgetState.timelineReads = 0;
    widgetState.snapshots = [];
    widgetState.listeners = [];
    widgetState.removals = 0;
    widgetState.timelineReadGate = null;
    mocks.runWidgetApprove.mockReset();
    mocks.linkingOpenURL.mockReset();
    mocks.linkingOpenURL.mockResolvedValue(undefined);
    mocks.lastSnapshot = null;
    clearRefresh.calls = 0;
    clearRefresh.hold = false;
    _resetIosSinkForTests();
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
  });

  afterEach(() => {
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
  });

  it('clears the marker before the action runs', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    const gate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementation(async () => {
      await gate.promise;
    });
    const sweep = runPendingWidgetActions();

    await vi.waitFor(() => {
      expect(widgetState.timeline[0]?.props).not.toHaveProperty('pendingAction');
    });
    gate.resolve(undefined);
    await sweep;

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(widgetState.timeline[0]?.props).toMatchObject({});
  });

  it('strips the marker only from pressed entries and keeps every frame', async () => {
    widgetState.timeline = [
      { date: new Date(1), props: { pendingAction: 'approve' } },
      { date: new Date(2), props: { statusLine: 'Updates delayed' } },
    ];

    await runPendingWidgetActions();

    expect(widgetState.timeline).toEqual([
      { date: new Date(1), props: {} },
      { date: new Date(2), props: { statusLine: 'Updates delayed' } },
    ]);
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('drops a carried press older than the TTL without running it', async () => {
    widgetState.timeline = [
      {
        date: new Date(1),
        props: {
          pendingAction: 'new-agent',
          pendingActionAt: Date.now() - PENDING_ACTION_TTL_MS - 1,
        },
      },
    ];

    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).not.toHaveBeenCalled();
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: {} }]);
  });

  it('opens the new-session screen for a New agent press without running Approve', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'new-agent' } }];
    _setLastGlanceableSnapshotForTests(snapshotFor([{ status: 'idle' }]));

    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions/new');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(widgetState.snapshots).toEqual([]);
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: {} }]);
  });

  it('routes an Approve press into the agents list without running an approval', async () => {
    widgetState.timeline = [
      { date: new Date(1), props: { pendingAction: 'approve', pendingApprovalKey: APPROVAL_KEY } },
    ];

    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(widgetState.snapshots).toEqual([]);
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: {} }]);
  });

  it('clears stale action feedback before opening the agents list', async () => {
    setSurfaceExtras({
      newestSessionTitle: 'Fix the flaky test',
      actionFeedback: 'couldNotApprove',
    });
    _setLastGlanceableSnapshotForTests(snapshotFor([{ status: 'permission' }], Date.now()));
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];

    await runPendingWidgetActions();

    expect(getSurfaceExtras().actionFeedback).toBeNull();
    expect(widgetState.snapshots).toHaveLength(1);
    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('never runs the same press twice on a second sweep', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];

    await runPendingWidgetActions();
    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('answers a press once when live delivery resolves after the foreground clear', async () => {
    widgetState.timeline = [
      { date: new Date(1), props: { pendingAction: 'approve', pendingActionAt: Date.now() } },
    ];

    const foreground = runPendingWidgetActions();
    const heldRead = Promise.withResolvers<null>();
    widgetState.timelineReadGate = heldRead.promise;
    const live = runPendingWidgetActions({ source: WIDGET_NAME });
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });
    heldRead.resolve(null);
    await Promise.all([foreground, live]);

    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
  });

  it('never runs the same press twice on overlapping sweeps', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    const gate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementation(async () => {
      await gate.promise;
    });
    const first = runPendingWidgetActions();
    const second = runPendingWidgetActions();
    gate.resolve(undefined);
    await Promise.all([first, second]);

    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
  });

  it('answers a press that lands while a sweep is running instead of dropping it', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    const gate = Promise.withResolvers<undefined>();
    let call = 0;
    mocks.linkingOpenURL.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        await gate.promise;
      }
    });
    const sweep = runPendingWidgetActions();
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });

    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    const live = runPendingWidgetActions({ source: WIDGET_NAME });
    gate.resolve(undefined);
    await Promise.all([sweep, live]);

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
    expect(widgetState.timeline[0]?.props).not.toHaveProperty('pendingAction');
    await runPendingWidgetActions();
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('waits for the held press read before the sweep decides to stop', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    const gate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementationOnce(async () => {
      await gate.promise;
    });
    const sweep = runPendingWidgetActions();
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });

    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    const heldRead = Promise.withResolvers<null>();
    widgetState.timelineReadGate = heldRead.promise;
    const live = runPendingWidgetActions({ source: WIDGET_NAME });

    gate.resolve(undefined);
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    heldRead.resolve(null);
    await Promise.all([sweep, live]);

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
  });

  it('revalidates the timeline before clearing a live widget press', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    widgetState.timelineReads = 0;

    await runPendingWidgetActions({ source: WIDGET_NAME });

    expect(widgetState.timelineReads).toBe(2);
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
    expect(widgetState.timeline[0]?.props).not.toHaveProperty('pendingAction');
  });

  it('ignores a foreign interaction source without reading the timeline', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    widgetState.timelineReads = 0;

    await runPendingWidgetActions({ source: 'ActiveAgentsLiveActivity' });

    expect(widgetState.timelineReads).toBe(0);
    expect(widgetState.timeline).toEqual([
      { date: new Date(1), props: { pendingAction: 'approve' } },
    ]);
    expect(mocks.linkingOpenURL).not.toHaveBeenCalled();
  });

  it('runs a racing press whose marker arrived during a live pre-read', async () => {
    widgetState.timeline = [];
    widgetState.timelineReads = 0;
    const firstRead = Promise.withResolvers<null>();
    widgetState.timelineReadGate = firstRead.promise;
    const stale = runPendingWidgetActions({ source: WIDGET_NAME });

    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    const racing = runPendingWidgetActions({ source: WIDGET_NAME });
    await racing;
    firstRead.resolve(null);
    await stale;

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
    expect(widgetState.timelineReads).toBe(3);
    expect(widgetState.timeline[0]?.props).not.toHaveProperty('pendingAction');
  });

  it('does not clear a press whose marker landed after the live validation snapshot', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    widgetState.timelineReads = 0;
    const firstRead = Promise.withResolvers<null>();
    widgetState.timelineReadGate = firstRead.promise;
    const first = runPendingWidgetActions({ source: WIDGET_NAME });

    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    firstRead.resolve(null);
    await first;

    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions/new');
    expect(widgetState.timeline).toEqual([{ date: new Date(2), props: {} }]);
    await runPendingWidgetActions({ source: WIDGET_NAME });
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
  });

  it('maps a live interaction event through the marker and runs it once', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    registerWidgetActionHandling();
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });

    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    widgetState.listeners[0]?.({
      source: WIDGET_NAME,
      target: '__expo_widgets_target_0',
      timestamp: NOW,
    });
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
    });

    widgetState.listeners[0]?.({
      source: 'ActiveAgentsLiveActivity',
      target: '__expo_widgets_target_0',
      timestamp: NOW,
    });
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('sweeps nothing when no entry carries a marker', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { primaryCount: 1 } }];

    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).not.toHaveBeenCalled();
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: { primaryCount: 1 } }]);
  });

  it('sweeps a cold-start press without a snapshot to rebuild from', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];

    await runPendingWidgetActions();

    expect(widgetState.timeline[0]?.props).toEqual({});
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
  });
});

// ── the live subscription ───────────────────────────────────────────────────

describe('registerWidgetActionHandling', () => {
  /**
   * The listener and its ownership are module state, so a fresh module graph is
   * the only way back to the state the app boots in — the same reset the
   * sibling `approve-action.test.ts` uses for its registration.
   */
  async function loadWidgetActions() {
    vi.resetModules();
    widgetState.timeline = [];
    widgetState.timelineReads = 0;
    widgetState.snapshots = [];
    widgetState.listeners = [];
    widgetState.removals = 0;
    widgetState.timelineReadGate = null;
    mocks.runWidgetApprove.mockReset();
    mocks.lastSnapshot = null;
    const widgetActions = await import('./widget-actions');
    return widgetActions;
  }

  it('subscribes once and removes the listener through the returned unsubscribe', async () => {
    const mod = await loadWidgetActions();
    mod.registerWidgetActionHandling();
    const unsubscribe = mod.registerWidgetActionHandling();

    // Two registrations must not install two listeners: each sweep would race
    // the same markers, and the second could answer a press the first is
    // already running.
    expect(widgetState.listeners).toHaveLength(1);

    unsubscribe();
    expect(widgetState.removals).toBe(1);
  });

  it('leaves a later registration alone when an earlier unsubscribe runs', async () => {
    const mod = await loadWidgetActions();
    const unsubscribeFirst = mod.registerWidgetActionHandling();
    mod.registerWidgetActionHandling();

    // The second registration owns the listener now; the first's unsubscribe
    // must not remove it, or widget presses would be dead until the next launch.
    unsubscribeFirst();
    expect(widgetState.removals).toBe(0);
    expect(widgetState.listeners).toHaveLength(1);
  });
});
