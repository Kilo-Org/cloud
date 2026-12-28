/* eslint-disable max-lines -- one cohesive native-adapter suite sharing the ActivityKit mock harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGlanceableSnapshot,
  GLANCEABLE_TERMINAL_MS,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { type GlanceableLiveActivityContentState } from '@kilocode/notifications/schemas';

type NativeRecord = {
  id: string;
  state: 'active' | 'stale' | 'ended' | 'dismissed';
  props: Partial<GlanceableLiveActivityContentState>;
  dismissAt: number | null;
  updateGate: Promise<void> | null;
  endGate: Promise<void> | null;
  endSubmitted: (() => void) | null;
  policies: string[];
};

// Model only the native boundary. The sink and expo-widgets adapter remain real.
// These records survive JS module recreation, not a native process restart.
const native = vi.hoisted(() => {
  const records: NativeRecord[] = [];
  const ignoredUpdates: string[] = [];
  const snapshots: unknown[] = [];
  const failures = { info: false };
  const system = { allowsLiveActivities: true };
  function add(props: string): NativeRecord {
    const record: NativeRecord = {
      id: `activity-${records.length}`,
      state: 'active',
      props: JSON.parse(props) as Partial<GlanceableLiveActivityContentState>,
      dismissAt: null,
      updateGate: null,
      endGate: null,
      endSubmitted: null,
      policies: [],
    };
    records.push(record);
    return record;
  }
  function wrap(record: NativeRecord) {
    return {
      getInfo: () => {
        if (failures.info) {
          throw new Error('Native state temporarily unavailable');
        }
        return { id: record.id, state: record.state };
      },
      getPushToken: async () => {
        await Promise.resolve();
        return `token-${record.id}`;
      },
      addListener: () => ({ remove: () => undefined }),
      update: async (props: string) => {
        await record.updateGate;
        if (record.state === 'active' || record.state === 'stale') {
          record.props = JSON.parse(props) as Partial<GlanceableLiveActivityContentState>;
        } else {
          ignoredUpdates.push(record.id);
        }
      },
      // eslint-disable-next-line max-params -- match the expo-widgets native bridge
      end: async (policy: string, afterDate?: number, props?: string, _contentDate?: number) => {
        record.policies.push(policy);
        record.endSubmitted?.();
        await record.endGate;
        // Ended content cannot update again; immediate dismissal can remove it.
        if (record.state === 'active' || record.state === 'stale') {
          record.props = JSON.parse(props ?? '{}') as Partial<GlanceableLiveActivityContentState>;
        }
        record.state = policy === 'immediate' ? 'dismissed' : 'ended';
        record.dismissAt = policy === 'immediate' ? Date.now() : (afterDate ?? null);
      },
    };
  }
  return { records, ignoredUpdates, snapshots, failures, system, add, wrap };
});

// The sink and its ending helpers read the foreground state and watch for the
// app leaving active while an idle-end debounce is pending.
const appState = vi.hoisted(() => ({
  currentState: 'active' as string,
  listeners: new Set<(state: string) => void>(),
  emit(next: string) {
    this.currentState = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  },
  reset() {
    this.currentState = 'active';
    this.listeners.clear();
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: {
    get currentState() {
      return appState.currentState;
    },
    addEventListener: (_name: string, listener: (state: string) => void) => {
      appState.listeners.add(listener);
      return { remove: () => appState.listeners.delete(listener) };
    },
  },
}));

vi.mock('expo-widgets', async () => {
  const { after } = await import('expo-widgets/src/Widgets');
  return {
    after,
    areLiveActivitiesEnabled: () => native.system.allowsLiveActivities,
    widgetsDirectory: 'file:///app-group/ExpoWidgets/',
  };
});

vi.mock('./system-switch', () => ({
  liveActivitiesAllowedBySystem: () => native.system.allowsLiveActivities,
}));
// The credential clear, and the terminal-frame re-write it gates, belongs to
// the widget-credential suite. Here it stays pending: loading the refresh
// module's trpc graph is not part of this adapter's contract, and no late write
// may reach these records.
vi.mock('@/lib/glanceable/home-widget-refresh', () => ({
  clearHomeWidgetRefresh: () => new Promise<void>(() => undefined),
  subscribeHomeWidgetRefreshCleared: () => () => undefined,
}));

vi.mock('expo-widgets/src/ExpoWidgets', () => ({
  default: {
    LiveActivityFactory: function LiveActivityFactory() {
      return {
        start: (props: string) => native.wrap(native.add(props)),
        getInstances: (includeEnded = false) =>
          native.records
            .filter(record =>
              includeEnded
                ? record.state !== 'dismissed'
                : record.state === 'active' || record.state === 'stale'
            )
            .toReversed()
            .map(record => native.wrap(record)),
      };
    },
  },
}));
vi.mock('./active-agents-live-activity', async () => {
  const { LiveActivityFactory } = await import('expo-widgets/src/Widgets');
  return {
    OPEN_AGENTS_URL: 'kiloapp:///cloud/sessions',
    getActiveAgentsLiveActivity: () =>
      new LiveActivityFactory('ActiveAgentsLiveActivity', () => ({
        banner: null,
      })),
  };
});
vi.mock('./active-agents-widget', () => ({
  ActiveAgentsWidget: {
    updateSnapshot: (props: unknown) => native.snapshots.push(props),
    updateTimeline: () => undefined,
  },
}));

const NOW = Date.parse('2026-01-02T00:00:00Z');
const CTX = { userId: 'u1', organizationId: null };

function snapshot(sessions: { status: string }[], revision = 0): GlanceableAgentsSnapshot {
  return buildGlanceableSnapshot({
    ...CTX,
    sessions,
    now: NOW + revision,
    previousRevision: revision,
  });
}

async function loadSink() {
  const { iosSink } = await import('./ios-sink');
  const { registerGlanceableSink } = await import('@/lib/glanceable/sink-registry');
  const { setNotificationPermissionGrantedValue } =
    await import('@/lib/glanceable/live-activity-switch');
  setNotificationPermissionGrantedValue(true);
  registerGlanceableSink(iosSink);
  return iosSink;
}

function firstActivity(): NativeRecord {
  const record = native.records[0];
  if (!record) {
    throw new Error('The native activity was not created');
  }
  return record;
}

function remoteEnd(record: NativeRecord): void {
  record.state = 'ended';
  record.props = { status: 'empty', running: 0, needsInput: 0, idle: 0 };
  record.dismissAt = Date.now() + 8000;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  appState.reset();
  native.records.length = 0;
  native.ignoredUpdates.length = 0;
  native.snapshots.length = 0;
  native.failures.info = false;
  native.system.allowsLiveActivities = true;
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('native adapter recovery', () => {
  it.each(['publish then start', 'start only'])(
    'recovers a remotely ended cached handle through %s without an empty Expo publication',
    async path => {
      const sink = await loadSink();
      sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
      remoteEnd(firstActivity());
      const fresh = snapshot([{ status: 'busy' }, { status: 'idle' }], 2);
      if (path === 'publish then start') {
        sink.publish(fresh);
      }
      sink.startOrUpdate(fresh, CTX);
      // The replacement waits on the remotely ended card's dismissal.
      await sink.waitForNativeTerminal?.();

      expect(native.records.filter(record => record.state === 'active')).toMatchObject([
        {
          // No row needs input, so the content state carries no wait.
          props: { running: 1, idle: 1, needsInputSince: null },
        },
      ]);
      expect(native.records).toHaveLength(2);
      expect(native.ignoredUpdates).toEqual([]);
      expect(firstActivity().props.running).toBe(0);
    }
  );

  it('adopts fresh native work instead of updating the remotely ended cached handle', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    remoteEnd(firstActivity());
    const adopted = native.add(JSON.stringify({ running: 9 }));
    const fresh = snapshot([{ status: 'question' }], 2);
    sink.publish(fresh);
    sink.startOrUpdate(fresh, CTX);
    await Promise.resolve();

    expect(native.records).toHaveLength(2);
    expect(adopted).toMatchObject({ state: 'active', props: { needsInput: 1, running: 0 } });
    expect(native.ignoredUpdates).toEqual([]);
  });

  it('excludes only the pending native ID when discovery recreates wrappers', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    const update = Promise.withResolvers<undefined>();
    firstActivity().updateGate = update.promise;
    sink.publish(snapshot([{ status: 'busy' }], 1));
    sink.publish(snapshot([], 2));
    const adopted = native.add(JSON.stringify({ running: 9 }));
    const fresh = snapshot([{ status: 'question' }], 3);
    sink.publish(fresh);
    sink.startOrUpdate(fresh, CTX);
    update.resolve(undefined);
    await sink.waitForNativeTerminal?.();

    expect(native.records).toHaveLength(2);
    expect(firstActivity()).toMatchObject({ state: 'ended', dismissAt: NOW + 8000 });
    expect(adopted).toMatchObject({ state: 'active', props: { needsInput: 1, running: 0 } });
  });

  it('retries a failed native state read without duplicating or updating an unverified handle', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    native.failures.info = true;
    sink.startOrUpdate(snapshot([{ status: 'question' }], 1), CTX);
    expect(firstActivity().props).toMatchObject({ running: 1, needsInput: 0 });
    native.failures.info = false;
    sink.startOrUpdate(snapshot([{ status: 'question' }], 2), CTX);
    await Promise.resolve();

    expect(native.records).toHaveLength(1);
    expect(firstActivity().props).toMatchObject({ running: 0, needsInput: 1 });
  });
});

describe('native adapter terminal privacy', () => {
  it.each([
    ['local', 'privacy'],
    ['local', 'signed_out'],
    ['remote', 'privacy'],
    ['remote', 'signed_out'],
  ] as const)('dismisses %s terminal content after JS restart for %s', async (source, status) => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    if (source === 'local') {
      sink.publish(snapshot([], 1));
      await sink.waitForNativeTerminal?.();
    } else {
      remoteEnd(firstActivity());
    }
    expect(firstActivity().dismissAt).toBe(NOW + 8000);

    vi.resetModules();
    const restarted = await loadSink();
    const cleanup = await import('@/lib/glanceable/cleanup');
    if (status === 'privacy') {
      cleanup.writePrivacySnapshotAndEnd();
    } else {
      cleanup.writeSignedOutSnapshotAndEnd();
    }
    await restarted.waitForNativeTerminal?.();

    expect(firstActivity()).toMatchObject({ state: 'dismissed', dismissAt: NOW });
    expect(native.snapshots.at(-1)).toMatchObject({ primaryCount: 0 });
    // Omitted, not null: UserDefaults rejects a null value. See toWidgetProps.
    expect(Object.values(native.snapshots.at(-1) ?? {})).not.toContain(null);
    expect(native.ignoredUpdates).toEqual([]);
  });

  it('orders privacy after an older submitted end without dismissing new-scope work', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    const end = Promise.withResolvers<undefined>();
    const submitted = Promise.withResolvers<undefined>();
    firstActivity().endGate = end.promise;
    firstActivity().endSubmitted = () => {
      submitted.resolve(undefined);
    };
    sink.publish(snapshot([], 1));
    await submitted.promise;
    const cleanup = await import('@/lib/glanceable/cleanup');
    cleanup.writePrivacySnapshotAndEnd();
    const ctx = { userId: 'u2', organizationId: 'new-org' };
    const fresh = buildGlanceableSnapshot({ ...ctx, sessions: [{ status: 'question' }], now: NOW });
    sink.publish(fresh);
    sink.startOrUpdate(fresh, ctx);
    end.resolve(undefined);
    await sink.waitForNativeTerminal?.();

    expect(firstActivity()).toMatchObject({
      state: 'dismissed',
      dismissAt: NOW,
      policies: ['after', 'immediate'],
    });
    expect(native.records.filter(record => record.state === 'active')).toMatchObject([
      { props: { needsInput: 1, running: 0 } },
    ]);
    expect(native.records).toHaveLength(2);
  });
});

describe('native adapter single card', () => {
  it('ends every activity it did not adopt, including one a push-to-start created', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    // A remote push-to-start that raced the local start, and a card left behind
    // by an earlier organization scope. Neither is known to this sink.
    native.add(JSON.stringify({ running: 2 }));
    native.add(JSON.stringify({ idle: 5 }));
    const fresh = snapshot([{ status: 'busy' }, { status: 'question' }], 1);
    sink.publish(fresh);
    sink.startOrUpdate(fresh, CTX);
    await sink.waitForNativeTerminal?.();

    expect(native.records.filter(record => record.state === 'active')).toMatchObject([
      { props: { running: 1, needsInput: 1 } },
    ]);
    expect(native.records).toHaveLength(3);
    expect(native.ignoredUpdates).toEqual([]);
  });
});

describe('native adapter deferred replacement', () => {
  async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  async function deferReplacement(sink: Awaited<ReturnType<typeof loadSink>>) {
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    const record = firstActivity();
    // Park the card in its idle terminal window so the next start must dismiss
    // it immediately; hold that dismissal so the replacement stays deferred.
    sink.publish(snapshot([], 1));
    await sink.waitForNativeTerminal?.();
    expect(record).toMatchObject({
      state: 'ended',
      dismissAt: NOW + GLANCEABLE_TERMINAL_MS,
    });

    const submitted = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    record.endSubmitted = () => {
      submitted.resolve(undefined);
    };
    record.endGate = gate.promise;

    sink.startOrUpdate(snapshot([{ status: 'busy' }], 2), CTX);
    await submitted.promise;
    expect(native.records).toHaveLength(1);
    return {
      release: () => {
        gate.resolve(undefined);
      },
    };
  }

  async function expectNoReplacement(sink: Awaited<ReturnType<typeof loadSink>>) {
    await sink.waitForNativeTerminal?.();
    await flushMicrotasks();
    expect(firstActivity()).toMatchObject({ state: 'dismissed' });
    expect(native.records).toHaveLength(1);
    expect(native.records.filter(record => record.state === 'active')).toEqual([]);
  }

  it.each(['signed_out', 'privacy'] as const)(
    'cancels a deferred start when the surface ends for %s',
    async status => {
      const sink = await loadSink();
      const { release } = await deferReplacement(sink);
      const cleanup = await import('@/lib/glanceable/cleanup');
      if (status === 'signed_out') {
        cleanup.writeSignedOutSnapshotAndEnd();
      } else {
        cleanup.writePrivacySnapshotAndEnd();
      }
      release();
      await expectNoReplacement(sink);
    }
  );

  it('cancels a deferred start when an immediate end runs for switch-off', async () => {
    const sink = await loadSink();
    const { release } = await deferReplacement(sink);
    sink.endImmediate();
    release();
    await expectNoReplacement(sink);
  });

  it('cancels a deferred start when a newer ineligible snapshot arrives', async () => {
    const sink = await loadSink();
    const { release } = await deferReplacement(sink);
    sink.startOrUpdate(snapshot([], 3), CTX);
    release();
    await expectNoReplacement(sink);
  });

  it('cancels a deferred start when a switch-off update arrives even if the switch returns', async () => {
    const sink = await loadSink();
    const { release } = await deferReplacement(sink);
    const { setLiveActivityEnabledValue } = await import('@/lib/glanceable/live-activity-switch');
    setLiveActivityEnabledValue(false);
    sink.startOrUpdate(snapshot([{ status: 'busy' }], 3), CTX);
    setLiveActivityEnabledValue(true);
    release();
    await expectNoReplacement(sink);
  });

  it('re-checks the system switch before raising a deferred start', async () => {
    const sink = await loadSink();
    const { release } = await deferReplacement(sink);
    native.system.allowsLiveActivities = false;
    release();
    await expectNoReplacement(sink);
    const { getActivityKitDenied } = await import('./ios-sink');
    expect(getActivityKitDenied()).toBe(true);
  });
});

describe('native adapter idle window', () => {
  it('never raises a card for idle-only work', async () => {
    const sink = await loadSink();
    const idle = snapshot([{ status: 'idle' }, { status: 'idle' }]);
    sink.publish(idle);
    sink.startOrUpdate(idle, CTX);
    await Promise.resolve();

    expect(native.records).toEqual([]);
  });

  it('keeps the same card when every agent goes idle', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }, { status: 'idle' }]), CTX);
    sink.publish(snapshot([{ status: 'idle' }], 1));
    await sink.waitForNativeTerminal?.();

    expect(native.records).toHaveLength(1);
    expect(firstActivity()).toMatchObject({
      state: 'active',
      dismissAt: null,
      props: { running: 0, idle: 1 },
    });
  });

  it('updates the same card when work resumes after idle', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    sink.publish(snapshot([{ status: 'idle' }], 1));
    const resumed = snapshot([{ status: 'busy' }], 2);
    sink.publish(resumed);
    sink.startOrUpdate(resumed, CTX);
    await sink.waitForNativeTerminal?.();

    expect(native.records).toHaveLength(1);
    expect(firstActivity()).toMatchObject({
      state: 'active',
      props: { running: 1, idle: 0 },
    });
  });

  it('applies the terminal window once idle work goes empty', async () => {
    const sink = await loadSink();
    sink.startOrUpdate(snapshot([{ status: 'busy' }]), CTX);
    sink.publish(snapshot([{ status: 'idle' }], 1));
    await sink.waitForNativeTerminal?.();

    sink.publish(snapshot([], 2));
    await sink.waitForNativeTerminal?.();
    expect(firstActivity().dismissAt).toBe(NOW + GLANCEABLE_TERMINAL_MS);
  });
});
