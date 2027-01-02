/* eslint-disable max-lines -- one cohesive sweep suite sharing the expo-widgets mock harness */
import { mockComponent, mockModifier } from './swift-ui-test-utils';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGlanceableSnapshot,
  GLANCEABLE_SNAPSHOT_EXPIRY_MS,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

import { _setLastGlanceableSnapshotForTests } from '@/lib/glanceable/persist';
import { getSurfaceExtras, setSurfaceExtras } from '@/lib/glanceable/surface-extras';

import { type UserInteractionEvent } from 'expo-widgets';

import { WIDGET_NAME } from './active-agents-widget';
import { _resetIosSinkForTests, publishWidgetSnapshot } from './ios-sink';
import {
  PENDING_ACTION_TTL_MS,
  pendingActionForEvent,
  pendingActionOf,
  registerWidgetActionHandling,
  runPendingWidgetActions,
} from './widget-actions';
import { buildGlanceableViewProps } from './view-props';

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

  it('clears the marker before opening the app for a cached approve press', async () => {
    widgetState.timeline = [
      {
        date: new Date(1),
        props: {
          primaryCount: 1,
          pendingAction: 'approve',
          pendingApprovalKey: APPROVAL_KEY,
        },
      },
    ];
    const gate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementation(async () => {
      await gate.promise;
    });
    const sweep = runPendingWidgetActions();

    // The marker was already gone while the app open was still in flight: a
    // crash mid-action reads as a dropped press, never a repeated one.
    await vi.waitFor(() => {
      expect(widgetState.timeline[0]?.props).not.toHaveProperty('pendingAction');
    });
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    gate.resolve(undefined);
    await sweep;

    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(widgetState.timeline[0]?.props).toMatchObject({ primaryCount: 1 });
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
    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions');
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

    // A press from a previous session is never answered late, and the stale
    // marker is cleared so it cannot linger in the stored timeline.
    expect(mocks.linkingOpenURL).not.toHaveBeenCalled();
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: {} }]);
  });

  it('runs a carried press inside the TTL and clears its recorded time', async () => {
    widgetState.timeline = [
      {
        date: new Date(1),
        props: { pendingAction: 'new-agent', pendingActionAt: Date.now() - 1000 },
      },
    ];

    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
    // Stripping the recorded time is the explicit clear: the extension finds no
    // marker left to carry forward, so the press cannot run twice.
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: {} }]);
  });

  it('never opens the same cached approve twice on a second sweep', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];

    await runPendingWidgetActions();
    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('answers a cached approve once when live delivery resolves after the foreground clear', async () => {
    widgetState.timeline = [
      { date: new Date(1), props: { pendingAction: 'approve', pendingActionAt: Date.now() } },
    ];
    const openGate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementation(async () => {
      await openGate.promise;
    });

    const foreground = runPendingWidgetActions();
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });
    const heldRead = Promise.withResolvers<null>();
    widgetState.timelineReadGate = heldRead.promise;
    const live = runPendingWidgetActions({ source: WIDGET_NAME });
    heldRead.resolve(null);
    openGate.resolve(undefined);
    await Promise.all([foreground, live]);

    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('never opens the same cached approve twice on overlapping sweeps', async () => {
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
    mocks.linkingOpenURL.mockImplementation(async () => {
      await gate.promise;
    });
    const sweep = runPendingWidgetActions();
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });

    // The second press lands mid-sweep: the intent patched its marker into the
    // stored timeline and the live listener delivered the event while the first
    // action was still in flight. The running sweep owes it a pass, or the tap
    // would only be answered at the next launch or foreground.
    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    const live = runPendingWidgetActions({ source: WIDGET_NAME });
    gate.resolve(undefined);
    await Promise.all([sweep, live]);

    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
    // The follow-up pass cleared the marker it ran, so a later sweep cannot
    // repeat the press it already answered.
    expect(widgetState.timeline[0]?.props).not.toHaveProperty('pendingAction');
    await runPendingWidgetActions();
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
  });

  it("answers a press whose marker the running action's republish erased", async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    const gate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementation(async () => {
      await gate.promise;
      // A republish writes fresh props from the snapshot and replaces the whole
      // timeline, which is what takes the mid-sweep press's marker with it.
      widgetState.timeline = [{ date: new Date(3), props: { primaryCount: 1 } }];
    });
    const sweep = runPendingWidgetActions();
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });

    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    const live = runPendingWidgetActions({ source: WIDGET_NAME });
    // Wait for the delivery read before the republish lands: the press is held
    // as an action, not as a marker a later pass could re-read.
    await live;
    gate.resolve(undefined);
    await sweep;

    // The follow-up pass answers the held press. Re-reading the timeline after
    // the republish finds no marker, which is the drop this covers.
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
  });

  it('waits for the held press read before the sweep decides to stop', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    const gate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementation(async () => {
      await gate.promise;
      widgetState.timeline = [{ date: new Date(3), props: { primaryCount: 1 } }];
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
    // Let the running sweep run out its queued pass before the read lands: the
    // drop this covers is that pass deciding to stop while the read is out.
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    heldRead.resolve(null);
    await Promise.all([sweep, live]);

    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
  });

  it('revalidates the timeline before clearing a live widget press', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    widgetState.timelineReads = 0;

    await runPendingWidgetActions({ source: WIDGET_NAME });

    // One read checks the live event's marker; the sweep reads again so its
    // clearing write can never be built from a snapshot a concurrent press
    // already outdated.
    expect(widgetState.timelineReads).toBe(2);
    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions');
    expect(widgetState.timeline[0]?.props).not.toHaveProperty('pendingAction');
  });

  it('re-reads the timeline on a resweep pass triggered mid-press', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    const gate = Promise.withResolvers<undefined>();
    mocks.linkingOpenURL.mockImplementation(async () => {
      await gate.promise;
    });
    const sweep = runPendingWidgetActions({ source: WIDGET_NAME });
    await vi.waitFor(() => {
      expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    });

    // The racing press is read at delivery, then the follow-up pass reads the
    // timeline fresh instead of reusing the first press's validation snapshot.
    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    const live = runPendingWidgetActions({ source: WIDGET_NAME });
    await live;
    gate.resolve(undefined);
    await sweep;

    // Validation read, sweep read, racing press delivery read, follow-up pass.
    expect(widgetState.timelineReads).toBe(4);
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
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
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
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
    // The live event's validation read captures the approve marker and stays
    // in flight while another press patches its new-agent marker into storage.
    const firstRead = Promise.withResolvers<null>();
    widgetState.timelineReadGate = firstRead.promise;
    const first = runPendingWidgetActions({ source: WIDGET_NAME });

    widgetState.timeline = [{ date: new Date(2), props: { pendingAction: 'new-agent' } }];
    firstRead.resolve(null);
    await first;

    // The sweep re-read the timeline rather than clearing from the stale
    // snapshot, so it answered the newer press and left no marker to drop.
    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions/new');
    expect(widgetState.timeline).toEqual([{ date: new Date(2), props: {} }]);
    // The newer press's own event arrives after that write: the press must not
    // be answered a second time.
    await runPendingWidgetActions({ source: WIDGET_NAME });
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
  });

  it('maps a live interaction event through the marker and opens once per press', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    registerWidgetActionHandling();
    // The launch sweep already picked the cold-start press up.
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

    // Another widget kind's press owns no marker here, and this sweep must not
    // run this widget's marker on its behalf.
    widgetState.listeners[0]?.({
      source: 'ActiveAgentsLiveActivity',
      target: '__expo_widgets_target_0',
      timestamp: NOW,
    });
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(2);
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });

  it('clears cached approve feedback, republishes fresh props, and opens the agents list', async () => {
    setSurfaceExtras({
      newestSessionTitle: 'Fix the flaky test',
      actionFeedback: 'couldNotApprove',
    });
    widgetState.timeline = [
      { date: new Date(1), props: { pendingAction: 'approve', pendingApprovalKey: APPROVAL_KEY } },
    ];
    _setLastGlanceableSnapshotForTests(snapshotFor([{ status: 'permission' }]));

    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).toHaveBeenCalledExactlyOnceWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(getSurfaceExtras().actionFeedback).toBeNull();
    expect(widgetState.snapshots).toHaveLength(1);
    expect(widgetState.snapshots[0]).toMatchObject({ newestTitle: 'glanceable.newestSession' });
  });

  it('keeps the delayed and expiry frames on the cached approve republish', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    // Built against the wall clock, unlike this suite's fixed `NOW` snapshots:
    // the two trailing frames have to still be ahead of `now` to be written.
    const snapshot = snapshotFor([{ status: 'permission' }], Date.now());
    _setLastGlanceableSnapshotForTests(snapshot);

    await runPendingWidgetActions();

    // The republish replaces the timeline, so it owes WidgetKit the same three
    // frames the sink writes: a single frame would leave a widget nothing
    // refreshes claiming the card as current past `expiresAt`.
    expect(widgetState.timeline).toHaveLength(3);
    expect(widgetState.timeline[1]?.props.statusLine).toBe('glanceable.stale');
    expect(widgetState.timeline[2]?.date.getTime()).toBe(Date.parse(snapshot.expiresAt));
    expect(widgetState.timeline[2]?.props).toMatchObject({ statusLine: 'glanceable.expired' });
  });

  it('schedules the terminal clear and restores the terminal frame on republish', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    mocks.lastSnapshot = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: Date.now(),
      status: 'signed_out',
    });
    clearRefresh.hold = true;

    await runPendingWidgetActions();
    expect(clearRefresh.calls).toBe(1);
    expect(widgetState.snapshots).toHaveLength(1);
    expect(widgetState.snapshots[0]).toMatchObject({ home: { status: 'signed_out' } });

    clearRefresh.hold = false;
    clearRefresh.release();
    await Promise.resolve();
    await Promise.resolve();

    // The native clear removed the terminal frame, so the sink rewrites it.
    expect(widgetState.snapshots).toHaveLength(2);
    expect(widgetState.snapshots.at(-1)).toMatchObject({ home: { status: 'signed_out' } });
  });

  it('does not restore a terminal frame superseded while the clear is pending', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    mocks.lastSnapshot = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: Date.now(),
      status: 'signed_out',
    });
    clearRefresh.hold = true;

    await runPendingWidgetActions();
    expect(clearRefresh.calls).toBe(1);
    publishWidgetSnapshot(snapshotFor([{ status: 'busy' }], Date.now()));
    expect(widgetState.snapshots).toHaveLength(2);

    clearRefresh.hold = false;
    clearRefresh.release();
    await Promise.resolve();
    await Promise.resolve();

    // A newer publish bumped the epoch, so the late clear cannot put the old
    // terminal frame back over the content frame.
    expect(widgetState.snapshots).toHaveLength(2);
    expect(widgetState.snapshots.at(-1)).toMatchObject({ home: { status: 'content' } });
  });

  it('writes one frame when the last snapshot already lapsed', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    // A snapshot that lapsed while the app was away: both trailing frames would
    // land behind the current one, and WidgetKit never rewinds to an entry it
    // has already passed, so the fresh frame keeps the timeline to itself.
    _setLastGlanceableSnapshotForTests(
      snapshotFor([{ status: 'permission' }], Date.now() - GLANCEABLE_SNAPSHOT_EXPIRY_MS - 60_000)
    );

    await runPendingWidgetActions();

    expect(widgetState.timeline).toHaveLength(1);
    expect(widgetState.timeline[0]?.props.newestTitle).not.toBe('glanceable.couldNotApprove');
  });

  it('clears the previous failure line before a cached approve republish', async () => {
    // The first press left its line owning the reserved slot.
    setSurfaceExtras({
      newestSessionTitle: 'Fix the flaky test',
      actionFeedback: 'couldNotApprove',
    });
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];
    let feedbackDuringOpen: string | null = 'not captured';
    let newestDuringOpen: string | null = 'not captured';
    mocks.linkingOpenURL.mockImplementation(() => {
      feedbackDuringOpen = getSurfaceExtras().actionFeedback;
      newestDuringOpen = buildGlanceableViewProps(
        snapshotFor([{ status: 'busy' }]),
        {},
        key => key
      ).newestTitle;
      return Promise.resolve();
    });

    await runPendingWidgetActions();

    // Without the up-front clear the widget would republish "Could not approve"
    // and the newest-session line would never come back.
    expect(feedbackDuringOpen).toBeNull();
    expect(newestDuringOpen).toBe('glanceable.newestSession');
    expect(getSurfaceExtras().actionFeedback).toBeNull();
  });

  it('opens the new-session screen for a New agent press without opening the agents list', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'new-agent' } }];
    _setLastGlanceableSnapshotForTests(snapshotFor([{ status: 'idle' }]));

    await runPendingWidgetActions();

    // Starting an agent needs the composer, so the press only lands on the
    // new-session screen: nothing runs in place and the widget is not redrawn.
    expect(mocks.linkingOpenURL).toHaveBeenCalledTimes(1);
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions/new');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(widgetState.snapshots).toEqual([]);
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: {} }]);
  });

  it('sweeps nothing when no entry carries a marker', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { primaryCount: 1 } }];

    await runPendingWidgetActions();

    expect(mocks.linkingOpenURL).not.toHaveBeenCalled();
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(widgetState.timeline).toEqual([{ date: new Date(1), props: { primaryCount: 1 } }]);
  });

  it('sweeps a cold-start cached approve without a snapshot to rebuild from', async () => {
    widgetState.timeline = [{ date: new Date(1), props: { pendingAction: 'approve' } }];

    await runPendingWidgetActions();

    // The marker is still cleared in place, so the widget stops claiming the
    // press even though no snapshot exists to rebuild full props from.
    expect(widgetState.timeline[0]?.props).toEqual({});
    expect(mocks.linkingOpenURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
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
