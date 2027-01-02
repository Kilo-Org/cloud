/* eslint-disable max-lines -- one cohesive sink + view-props suite sharing the expo-widgets/@expo/ui mock harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGlanceableSnapshot,
  buildOpaqueScopeKey,
  GLANCEABLE_STALE_MS,
  type GlanceableAgentsSnapshot,
  type GlanceableSnapshotStatusOverride,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { CLOUD_AGENT_CONNECTION_ID } from '@kilocode/app-shared/cloud-agent';
import { emptyHomeWidgetDetails } from '@kilocode/app-shared/home-widget';
import { type GlanceableLiveActivityContentState } from '@kilocode/notifications/schemas';
import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import {
  _resetHomeWidgetDataForTests,
  _setHomeWidgetStoreForTests,
  rememberHomeWidgetData,
} from '@/lib/glanceable/home-widget-data';

import {
  _resetLiveActivitySwitchForTests,
  setLiveActivityEnabledValue,
  setNotificationPermissionGrantedValue,
} from '@/lib/glanceable/live-activity-switch';
import {
  _resetGlanceablePersistForTests,
  _setGlanceableRestoreUnavailableForTests,
  _setLastGlanceableSnapshotForTests,
  _setSecureStoreForTests,
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import {
  rememberSnapshotRows,
  setFollowedSessionsSource,
} from '@/lib/glanceable/followed-sessions';
import { getSurfaceExtras, setSurfaceExtras } from '@/lib/glanceable/surface-extras';
import { writePrivacySnapshotAndEnd, writeSignedOutSnapshotAndEnd } from '@/lib/glanceable/cleanup';
import { GlanceablePublisher } from '@/lib/glanceable/publisher';
import {
  registerGlanceableSink,
  setGlanceableDelivery,
  unregisterGlanceableSink,
  writeGlanceableFrame,
} from '@/lib/glanceable/sink-registry';
import {
  _resetWaitingAskForTests,
  getWaitingAsk,
  recordWaitingAsk,
  type WaitingAsk,
} from '@/lib/glanceable/waiting-ask';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';

import { ActiveAgentsWidget } from './active-agents-widget';
import {
  _resetIosSinkForTests,
  adoptNativeActivity,
  clearActivityKitDeniedIfAvailable,
  getActivityKitDenied,
  iosSink,
  renderStoredSnapshotWithNotice,
  republishAggregateCard,
  setGlanceableActionApproving,
  setGlanceableActionNotice,
  sweepStrayActivities,
} from './ios-sink';
import {
  buildGlanceableLiveActivityContentState,
  buildGlanceableViewProps,
  type GlanceableViewProps,
  staleTimelineFrame,
  toWidgetProps,
} from './view-props';

// Native surfaces are unreachable under vitest: expo-widgets factories, the
// swift-ui component tree, and react-native are stubbed so the sink is the real
// logic under test.
// The credential clear is the module that deletes the widget's stored timeline.
// It stays pending by default, so no case that ends in a terminal frame also
// schedules a late write into another case's recorded surfaces.
const mockClearListeners = vi.hoisted(() => new Set<() => void>());
const mockClearWidgetCredential = vi.hoisted(() => vi.fn(() => new Promise<void>(() => undefined)));
function notifyMockClearListeners(): void {
  const listeners = [...mockClearListeners];
  for (const listener of listeners) {
    listener();
  }
}
vi.mock('@/lib/glanceable/home-widget-refresh', () => ({
  clearHomeWidgetRefresh: async () => {
    await mockClearWidgetCredential();
    notifyMockClearListeners();
  },
  subscribeHomeWidgetRefreshCleared: (listener: () => void) => {
    mockClearListeners.add(listener);
    return () => {
      mockClearListeners.delete(listener);
    };
  },
}));
vi.mock('@expo/ui/swift-ui', () => ({
  Text: () => null,
  VStack: () => null,
  HStack: () => null,
  Spacer: () => null,
}));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityElement: () => ({}),
  accessibilityLabel: () => ({}),
  containerBackground: () => ({}),
  font: () => ({}),
  foregroundStyle: () => ({}),
  frame: () => ({}),
  widgetURL: () => ({}),
}));
// The sink used to watch AppState for idle-end debounce. Keep the mock so
// leftover listeners in this suite still resolve.
const mockAppState = vi.hoisted(() => ({
  currentState: 'active' as string,
  listeners: new Set<(state: string) => void>(),
  leaveActive(next: string) {
    this.currentState = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  },
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  PlatformColor: (name: string) => name,
  AppState: {
    get currentState() {
      return mockAppState.currentState;
    },
    addEventListener: (_type: string, listener: (state: string) => void) => {
      mockAppState.listeners.add(listener);
      return { remove: () => mockAppState.listeners.delete(listener) };
    },
  },
}));

const mockState = vi.hoisted(() => ({
  startError: null as { code: string; message: string } | null,
  instancesError: null as { code: string; message: string } | null,
  instancesFailures: 0,
  startedInfoFailures: 0,
  instances: [] as object[],
  getInstancesCalls: 0,
  started: [] as { props: unknown; url?: string; ended: boolean; dismissAt: number | null }[],
  updated: [] as unknown[],
  snapshots: [] as unknown[],
  timeline: [] as { date: Date; props: unknown }[],
  ended: [] as { policy: unknown; props?: unknown; contentDate?: unknown }[],
  updatePromise: null as Promise<void> | null,
  systemAllows: true,
}));

vi.mock('./system-switch', () => ({
  liveActivitiesAllowedBySystem: () => mockState.systemAllows,
}));

vi.mock('expo-widgets', () => ({
  after: (date: Date) => ({ after: date }),
  areLiveActivitiesEnabled: () => mockState.systemAllows,
  widgetsDirectory: 'file:///app-group/ExpoWidgets/',
  createLiveActivity: () => ({
    start: (props: unknown, url?: string) => {
      if (mockState.startError !== null) {
        const error = new Error(mockState.startError.message) as Error & { code: string };
        error.code = mockState.startError.code;
        throw error;
      }
      const state = { props, url, ended: false, dismissAt: null as number | null };
      const id = `local-${mockState.started.length}`;
      mockState.started.push(state);
      const instance = {
        getInfo: () => {
          if (mockState.startedInfoFailures > 0) {
            mockState.startedInfoFailures -= 1;
            throw new Error('ActivityKit instance info unavailable');
          }
          return { id, state: state.ended ? 'ended' : 'active' };
        },
        getPushToken: vi.fn().mockResolvedValue(null),
        update: async (next: unknown) => {
          mockState.updated.push(next);
          if (mockState.updatePromise !== null) {
            await mockState.updatePromise;
          }
          state.props = next;
        },
        end: (
          policy: 'immediate' | { after: Date },
          finalProps?: unknown,
          contentDate?: unknown
        ) => {
          state.ended = true;
          state.dismissAt = policy === 'immediate' ? Date.now() : policy.after.getTime();
          state.props = finalProps;
          if (policy === 'immediate') {
            mockState.instances = mockState.instances.filter(current => current !== instance);
          }
          mockState.ended.push({ policy, props: finalProps, contentDate });
        },
      };
      mockState.instances.push(instance);
      return instance;
    },
    getInstances: (includeEnded = false) => {
      mockState.getInstancesCalls += 1;
      if (mockState.instancesFailures > 0) {
        mockState.instancesFailures -= 1;
        throw new Error('ActivityKit transient discovery failure');
      }
      if (mockState.instancesError !== null) {
        const error = new Error(mockState.instancesError.message) as Error & { code: string };
        error.code = mockState.instancesError.code;
        throw error;
      }
      return mockState.instances
        .map((instance, index) => ({
          getInfo: () => ({ id: `adopted-${index}`, state: 'active' }),
          ...instance,
        }))
        .filter(instance => includeEnded || instance.getInfo().state === 'active');
    },
  }),
  createWidget: () => ({
    updateSnapshot: (props: unknown) => {
      mockState.snapshots.push(props);
      mockState.timeline = [{ date: new Date(), props }];
    },
    updateTimeline: (entries: { date: Date; props: unknown }[]) => {
      mockState.timeline = entries;
    },
    reload: () => undefined,
    getTimeline: () => [],
  }),
}));

const NOW = 1_750_000_000_000;
const CTX = { userId: 'u1', organizationId: null };

// Fake SecureStore surface so the persisted-snapshot read never loads the
// native module; the notice path reads the mirror a background press leaves.
const secureStore = new Map<string, string>();
const secureStoreMock = {
  setItemAsync: async (key: string, value: string) => {
    secureStore.set(key, value);
    await Promise.resolve();
  },
  getItemAsync: async (key: string) => {
    await Promise.resolve();
    return secureStore.get(key) ?? null;
  },
};

const subscriptions = new Set<string>();
const delivery = {
  registerScopeTokens: vi.fn(() => subscriptions.add('scope')),
  registerTokens: vi.fn(() => {
    subscriptions.add('scope');
    subscriptions.add('activity');
  }),
  cleanupTokens: vi.fn((lifetime: 'scope' | 'activity') => {
    subscriptions.delete('activity');
    if (lifetime === 'scope') {
      subscriptions.delete('scope');
    }
  }),
  unregisterTokens: vi.fn().mockImplementation(async () => {
    await Promise.resolve();
    subscriptions.clear();
    return { ok: true, tokens: [] };
  }),
};

function snapshotFor(
  sessions: { status: string; statusUpdatedAt?: string }[],
  revision = 0,
  status?: GlanceableSnapshotStatusOverride
): GlanceableAgentsSnapshot {
  return buildGlanceableSnapshot({
    sessions,
    userId: 'u1',
    organizationId: null,
    now: NOW,
    previousRevision: revision,
    ...(status === undefined ? {} : { status }),
  });
}

/** How many of the given native cards were asked to end. */
function endedCount(cards: { end: ReturnType<typeof vi.fn> }[]): number {
  return cards.filter(card => card.end.mock.calls.length > 0).length;
}

beforeEach(() => {
  _resetLiveActivitySwitchForTests();
  setNotificationPermissionGrantedValue(true);
  _resetIosSinkForTests();
  _resetGlanceablePersistForTests();
  _resetHomeWidgetDataForTests();
  _setHomeWidgetStoreForTests(secureStoreMock);
  _resetWaitingAskForTests();
  _resetGlanceablePersistForTests();
  rememberSnapshotRows(buildOpaqueScopeKey(CTX), []);
  secureStore.clear();
  _setSecureStoreForTests(secureStoreMock);
  mockAppState.currentState = 'active';
  mockAppState.listeners.clear();
  subscriptions.clear();
  mockState.startError = null;
  mockState.instancesError = null;
  mockState.instancesFailures = 0;
  mockState.startedInfoFailures = 0;
  mockState.instances = [];
  mockState.getInstancesCalls = 0;
  mockState.started = [];
  mockState.updated = [];
  mockState.snapshots = [];
  mockState.timeline = [];
  mockState.ended = [];
  mockState.updatePromise = null;
  mockState.systemAllows = true;
  setGlanceableDelivery(delivery);
  registerGlanceableSink(iosSink);
  vi.clearAllMocks();
});

afterEach(() => {
  unregisterGlanceableSink(iosSink);
  setTelemetrySink(null);
  vi.useRealTimers();
});

describe('iosSink start and update', () => {
  it('registers a session-less scope without a Live Activity and accepts later background work', () => {
    const publisher = new GlanceablePublisher({ sinks: [iosSink], now: () => NOW });
    publisher.handleSessions([], CTX);

    expect(mockState.started).toEqual([]);
    expect(mockState.snapshots.at(-1)).toMatchObject({ statusLine: 'No agents waiting' });
    expect(subscriptions).toEqual(new Set(['scope']));

    publisher.handleSessions([{ status: 'busy' }], CTX);
    expect(mockState.started).toMatchObject([{ ended: false, props: { running: 1 } }]);
    expect(subscriptions).toEqual(new Set(['scope', 'activity']));
    publisher.dispose();
  });

  it('starts nothing while the in-app switch is off, and starts once it is on', () => {
    setLiveActivityEnabledValue(false);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    expect(mockState.started).toEqual([]);
    // The widget families are not covered by this switch: they are opt-in by
    // placement, so publish still writes their timeline.
    iosSink.publish(snapshotFor([{ status: 'busy' }], 0));
    expect(mockState.snapshots.at(-1)).toMatchObject({ primaryCount: 1 });

    setLiveActivityEnabledValue(true);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);
    expect(mockState.started.length).toBe(1);
  });

  it('starts no card before notification permission is granted, and starts once it is', () => {
    // A first start raises iOS's "Allow Live Activities?" prompt, so a fresh
    // install must not reach it before the user opted in to notifications.
    setNotificationPermissionGrantedValue(false);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    expect(mockState.started).toEqual([]);

    setNotificationPermissionGrantedValue(true);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);
    expect(mockState.started.length).toBe(1);
  });

  it('keeps updating a card it already holds after the permission is revoked', () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    setNotificationPermissionGrantedValue(false);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 1), CTX);

    expect(mockState.started.length).toBe(1);
    expect(mockState.updated.length).toBe(1);
  });

  it('starts once and updates the same activity on a newer revision', () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);

    expect(mockState.started.length).toBe(1);
    expect(mockState.updated.length).toBe(1);
    expect(subscriptions).toEqual(new Set(['scope', 'activity']));
    expect(delivery.unregisterTokens).not.toHaveBeenCalled();
  });

  it('discards an older revision without overwriting the newest props', async () => {
    const newer = snapshotFor([{ status: 'busy' }], 1);
    const older = {
      ...snapshotFor([{ status: 'busy' }, { status: 'busy' }], 0),
      updatedAt: new Date(NOW - 60_000).toISOString(),
    };
    iosSink.startOrUpdate(newer, CTX);
    iosSink.startOrUpdate(older, CTX);

    expect(mockState.started.length).toBe(1);
    expect(mockState.updated.length).toBe(0);

    iosSink.endImmediate();
    await vi.waitFor(() => {
      expect(mockState.ended.length).toBe(1);
    });
    expect(mockState.ended[0]?.contentDate).toBeInstanceOf(Date);
    expect(
      (mockState.ended[0]?.props as GlanceableLiveActivityContentState | undefined)?.running
    ).toBe(1);
  });

  it('never starts for a waiting snapshot', () => {
    iosSink.startOrUpdate(snapshotFor([], 0, 'waiting'), CTX);

    expect(mockState.started.length).toBe(0);
    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });

  it('sets activityKitDenied and skips the start when ActivityKit is denied', () => {
    mockState.startError = {
      code: 'ERR_LIVE_ACTIVITIES_NOT_SUPPORTED',
      message: 'Live Activities are not supported on this device',
    };

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(mockState.started.length).toBe(0);
    expect(getActivityKitDenied()).toBe(true);
    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });

  it('does not mark ActivityKit denied on a transient start failure and retries later', () => {
    mockState.startError = {
      code: 'ERR_START_LIVE_ACTIVITY',
      message: 'Failed to start live activity: transient',
    };

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(mockState.started.length).toBe(0);
    expect(getActivityKitDenied()).toBe(false);
    expect(delivery.registerTokens).not.toHaveBeenCalled();

    mockState.startError = null;
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);
    expect(mockState.started.length).toBe(1);
    expect(getActivityKitDenied()).toBe(false);
  });

  it('materializes each discovered instance once per refresh', async () => {
    const card = (id: string) => {
      const getInfo = vi.fn(() => ({ id, state: 'active' }));
      const end = vi.fn().mockResolvedValue(undefined);
      const update = vi.fn().mockResolvedValue(undefined);
      return { getInfo, end, update, getPushToken: vi.fn().mockResolvedValue(null) };
    };
    const cards = [card('a'), card('b'), card('c')];
    mockState.instances = cards;

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);

    expect(mockState.getInstancesCalls).toBe(1);
    for (const item of cards) {
      expect(item.getInfo).toHaveBeenCalledTimes(1);
    }
    await vi.waitFor(() => {
      expect(cards[0]?.end).toHaveBeenCalledTimes(1);
      expect(cards[1]?.end).toHaveBeenCalledTimes(1);
    });
    expect(cards[2]?.end).not.toHaveBeenCalled();
    expect(cards[2]?.update).toHaveBeenCalledTimes(1);
  });

  it('enumerates native instances once before starting on publish', () => {
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1), CTX);

    expect(mockState.started).toHaveLength(1);
    // One read before the start plus startCard's post-start duplicate check.
    expect(mockState.getInstancesCalls).toBe(2);
  });

  it('retains and registers a started card when the first info read fails', () => {
    mockState.startedInfoFailures = 1;

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(mockState.started).toHaveLength(1);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
    expect(subscriptions.has('activity')).toBe(true);

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 1), CTX);

    expect(mockState.started).toHaveLength(1);
    expect(mockState.updated).toContainEqual(expect.objectContaining({ running: 2 }));
  });

  it('retires a cached card that ended remotely when native discovery fails', () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    expect(subscriptions.has('activity')).toBe(true);
    const [started] = mockState.started;
    if (started === undefined) {
      throw new Error('expected a started activity');
    }
    started.ended = true;
    mockState.instancesError = {
      code: 'ERR_ACTIVITY_TRANSIENT',
      message: 'native discovery failed',
    };

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);

    expect(subscriptions.has('activity')).toBe(false);
    expect(delivery.cleanupTokens).toHaveBeenCalledWith('activity', expect.anything());
  });

  it('retires a cached card that ended remotely when a discovered instance read fails', () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    expect(subscriptions.has('activity')).toBe(true);
    const [started] = mockState.started;
    if (started === undefined) {
      throw new Error('expected a started activity');
    }
    started.ended = true;
    mockState.instances.push({
      getInfo: () => {
        throw new Error('ActivityKit instance info unavailable');
      },
    });

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);

    expect(subscriptions.has('activity')).toBe(false);
    expect(delivery.cleanupTokens).toHaveBeenCalledWith('activity', expect.anything());
  });

  it('still ends cards materialized before a failing native info read', async () => {
    const ended: string[] = [];
    const card = (id: string, failInfo: boolean) => ({
      getInfo: () => {
        if (failInfo) {
          throw new Error('ActivityKit instance info unavailable');
        }
        return { id, state: 'active' };
      },
      getPushToken: vi.fn().mockResolvedValue(null),
      end: vi.fn(() => {
        ended.push(id);
        return Promise.resolve();
      }),
    });
    mockState.instances = [card('first', false), card('second', true)];

    iosSink.publish(snapshotFor([], 0, 'privacy'));
    await iosSink.waitForNativeTerminal?.();

    expect(ended).toEqual(['first']);
  });

  it('retries native discovery through the start fallback after a transient read failure', () => {
    mockState.instancesFailures = 1;

    iosSink.publish(snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(mockState.started).toHaveLength(1);
  });

  it('adopts the newest existing instance instead of starting a second activity', () => {
    mockState.instances = [
      {
        update: (next: unknown) => {
          mockState.updated.push(next);
        },
      },
    ];

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(mockState.started.length).toBe(0);
    expect(mockState.updated.length).toBe(1);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
  });

  it('retires a card dismissed between lookup and update, then adopts its replacement', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const replacement = { update: vi.fn().mockResolvedValue(undefined) };
    const dismissed = {
      getPushToken: vi.fn().mockResolvedValue(null),
      update: vi.fn(async () => {
        await Promise.resolve();
        mockState.instances = [replacement];
        throw Object.assign(new Error("Can't find live activity with id: adopted-0"), {
          code: 'ERR_LIVE_ACTIVITY_NOT_FOUND',
        });
      }),
    };
    mockState.instances = [dismissed];
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }]), CTX);

    await vi.waitFor(() => {
      expect(subscriptions.has('activity')).toBe(false);
    });
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 1), CTX);

    expect(replacement.update).toHaveBeenCalledWith(
      expect.objectContaining({ running: 2 }),
      expect.any(Number),
      expect.any(Number)
    );
    expect(dismissed.update).toHaveBeenCalledTimes(1);
    expect(mockState.started).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it('does not retire a replacement when the previous card rejects late', async () => {
    const pending = Promise.withResolvers<undefined>();
    let state = 'active';
    mockState.instances = [
      {
        getInfo: () => ({ id: 'previous', state }),
        getPushToken: vi.fn().mockResolvedValue(null),
        update: () => pending.promise,
      },
    ];
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }]), CTX);

    state = 'dismissed';
    const replacement = { update: vi.fn().mockResolvedValue(undefined) };
    mockState.instances = [replacement];
    const latest = snapshotFor([{ status: 'busy' }], 1);
    iosSink.startOrUpdate(latest, CTX);
    const error = Object.assign(new Error('Activity dismissed'), {
      code: 'ERR_LIVE_ACTIVITY_NOT_FOUND',
    });
    pending.reject(error);
    await expect(pending.promise).rejects.toBe(error);

    expect(subscriptions.has('activity')).toBe(true);
    iosSink.startOrUpdate(latest, CTX);
    expect(replacement.update).toHaveBeenCalledTimes(1);
  });

  it('reports an unexpected native update error once and still ends the card', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const update = Promise.withResolvers<undefined>();
    const error = new Error('ActivityKit update failed');
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }]), CTX);
    mockState.updatePromise = update.promise;
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1));
    iosSink.endImmediate();
    expect(mockState.ended).toHaveLength(0);

    update.reject(error);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.ended).toHaveLength(1);
    expect(events).toEqual([expect.objectContaining({ error })]);
  });

  it('reports a recurring update failure once until the same card updates successfully', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const update = vi.fn<() => Promise<undefined>>();
    mockState.instances = [{ update }];

    const failUpdate = async (revision: number) => {
      const error = new Error('ActivityKit update failed');
      const result = Promise.reject(error);
      update.mockReturnValueOnce(result);
      iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], revision), CTX);
      await expect(result).rejects.toBe(error);
    };

    await failUpdate(0);
    await failUpdate(1);
    expect(events).toHaveLength(1);

    const success = Promise.resolve(undefined);
    update.mockReturnValueOnce(success);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 2), CTX);
    await success;

    await failUpdate(3);
    expect(events).toHaveLength(2);
    expect(mockState.started).toHaveLength(0);
  });
});

describe('iosSink coordinated frame delivery', () => {
  afterEach(() => {
    setFollowedSessionsSource(null);
  });

  it('starts one card and registers its token without repeating native work', () => {
    const snapshot = snapshotFor([{ status: 'busy' }], 0);

    expect(writeGlanceableFrame([iosSink], snapshot, CTX)).toBe(true);

    expect(mockState.snapshots).toHaveLength(1);
    expect(mockState.started).toHaveLength(1);
    expect(mockState.updated).toHaveLength(0);
    // One reconciliation read plus the post-start duplicate check.
    expect(mockState.getInstancesCalls).toBe(2);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
    expect(delivery.registerTokens).toHaveBeenCalledWith(
      expect.objectContaining({ revision: snapshot.revision }),
      CTX.organizationId,
      CTX.userId,
      expect.anything()
    );
  });

  it('updates an existing card with one enumeration and one native update', () => {
    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 0), CTX);
    mockState.getInstancesCalls = 0;
    mockState.updated.length = 0;
    delivery.registerTokens.mockClear();
    const next = snapshotFor([{ status: 'busy' }, { status: 'busy' }], 1);

    expect(writeGlanceableFrame([iosSink], next, CTX)).toBe(true);

    expect(mockState.started).toHaveLength(1);
    expect(mockState.getInstancesCalls).toBe(1);
    expect(mockState.updated).toHaveLength(1);
    expect(mockState.updated[0]).toMatchObject({ running: 2 });
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
    expect(mockState.snapshots).toHaveLength(2);
  });

  it('keeps revision ordering when an older context frame arrives', () => {
    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 1), CTX);
    mockState.updated.length = 0;
    const older = snapshotFor([{ status: 'busy' }, { status: 'busy' }], 0);

    writeGlanceableFrame([iosSink], older, CTX);

    expect(mockState.started).toHaveLength(1);
    expect(mockState.updated).toHaveLength(0);
  });

  it('does not raise a card when followed counts remove all aggregate work', () => {
    setFollowedSessionsSource({
      ids: () => ['ses_1'],
      counts: () => ({ running: 1, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
    });

    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(mockState.started).toHaveLength(0);
    expect(mockState.updated).toHaveLength(0);
    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });

  it('dismisses the aggregate card when a followed-only frame leaves no work', async () => {
    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 0), CTX);
    mockState.updated.length = 0;
    setFollowedSessionsSource({
      ids: () => ['ses_1'],
      counts: () => ({ running: 1, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
    });

    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 1), CTX);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(1);
    expect(mockState.started[0]?.ended).toBe(true);
    expect(mockState.updated).toHaveLength(0);
    expect(mockState.ended).toHaveLength(1);
  });

  it('dismisses immediately on a terminal context frame', async () => {
    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 0), CTX);
    mockState.updated.length = 0;

    writeGlanceableFrame([iosSink], snapshotFor([], 1, 'privacy'), CTX);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(1);
    expect(mockState.ended).toHaveLength(1);
    expect(mockState.ended[0]?.policy).toBe('immediate');
    expect(mockState.ended[0]?.props).toMatchObject({ status: 'privacy' });
    expect(mockState.updated).toHaveLength(0);
  });

  it('still reconciles ActivityKit and later sinks when the widget write throws', () => {
    const updateSpy = vi.spyOn(ActiveAgentsWidget, 'updateSnapshot').mockImplementationOnce(() => {
      throw new Error('widget unavailable');
    });
    const otherSink = {
      publish: vi.fn(),
      startOrUpdate: vi.fn(),
      endImmediate: vi.fn(),
    };
    try {
      const ok = writeGlanceableFrame(
        [iosSink, otherSink],
        snapshotFor([{ status: 'busy' }], 0),
        CTX
      );

      expect(ok).toBe(false);
      expect(mockState.started).toHaveLength(1);
      expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
      expect(otherSink.publish).toHaveBeenCalledTimes(1);
      expect(otherSink.startOrUpdate).toHaveBeenCalledTimes(1);
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('still publishes the widget when the widget succeeds but ActivityKit discovery fails', () => {
    mockState.instancesFailures = 2;

    const ok = writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(ok).toBe(false);
    expect(mockState.snapshots).toHaveLength(1);
    expect(mockState.started).toHaveLength(0);
    expect(mockState.getInstancesCalls).toBe(2);
  });

  it('does not fail the frame when Live Activities are switched off or denied', () => {
    setLiveActivityEnabledValue(false);
    mockState.instancesFailures = 2;

    expect(writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 0), CTX)).toBe(true);
    expect(mockState.getInstancesCalls).toBe(0);
    expect(mockState.started).toHaveLength(0);

    setLiveActivityEnabledValue(true);
    mockState.systemAllows = false;
    mockState.instancesFailures = 2;

    expect(writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 1), CTX)).toBe(true);
    expect(mockState.getInstancesCalls).toBe(0);
    expect(mockState.started).toHaveLength(0);
  });

  it('does not fail an idle-only frame with no known card when discovery fails', () => {
    mockState.instancesError = {
      code: 'ERR_ACTIVITY_TRANSIENT',
      message: 'native discovery failed',
    };

    const ok = writeGlanceableFrame([iosSink], snapshotFor([{ status: 'idle' }], 0), CTX);

    expect(ok).toBe(true);
    expect(mockState.getInstancesCalls).toBe(1);
    expect(mockState.started).toHaveLength(0);
  });

  it('retries discovery for an existing card with idle-only work and reports failure', () => {
    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }], 0), CTX);
    mockState.getInstancesCalls = 0;
    mockState.instancesFailures = 2;

    const ok = writeGlanceableFrame([iosSink], snapshotFor([{ status: 'idle' }], 1), CTX);

    expect(ok).toBe(false);
    expect(mockState.getInstancesCalls).toBe(2);
  });

  it('refreshes a deferred start before discovery fails', async () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 2), CTX);
    mockState.instancesFailures = 2;

    const newer = snapshotFor([{ status: 'question' }, { status: 'question' }], 3);
    expect(writeGlanceableFrame([iosSink], newer, CTX)).toBe(false);

    await iosSink.waitForNativeTerminal?.();
    expect(mockState.started).toHaveLength(2);
    expect(mockState.started[1]?.props).toMatchObject({ needsInput: 2, running: 0 });
  });

  it('refreshes a deferred start from a newer context-less publish', async () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 2), CTX);

    iosSink.publish(snapshotFor([{ status: 'question' }, { status: 'question' }], 3));

    await iosSink.waitForNativeTerminal?.();
    expect(mockState.started).toHaveLength(2);
    expect(mockState.started[1]?.props).toMatchObject({ needsInput: 2, running: 0 });
  });

  it('opens a deferred context frame with the reduced followed card', async () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });
    setFollowedSessionsSource({
      ids: () => ['ses_1'],
      counts: () => ({ running: 1, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
    });

    writeGlanceableFrame([iosSink], snapshotFor([{ status: 'busy' }, { status: 'busy' }], 2), CTX);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(2);
    expect(mockState.started[1]).toMatchObject({
      ended: false,
      props: { running: 1, needsInput: 0 },
    });
  });

  it('cancels a deferred start when a newer terminal frame arrives', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 2), CTX);
    // A reconcile frame with no eligible work takes the terminal branch before
    // discovery; it must still drop the deferred start instead of letting a
    // stale card open once the earlier dismissal settles.
    iosSink.publish(snapshotFor([], 3), CTX);
    await vi.advanceTimersByTimeAsync(0);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(1);
  });

  it('does not rewind an adopted card when a deferred start settles after a newer frame', async () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 2), CTX);
    // A push-to-start card appears while the replacement waits out the dismissal.
    const adopted = {
      getInfo: () => ({ id: 'adopted-push', state: 'active' }),
      getPushToken: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue(undefined),
      end: vi.fn(),
    };
    mockState.instances.push(adopted);

    const newer = snapshotFor([{ status: 'question' }, { status: 'question' }], 3);
    expect(writeGlanceableFrame([iosSink], newer, CTX)).toBe(true);

    await iosSink.waitForNativeTerminal?.();
    expect(adopted.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ needsInput: 2, running: 0 }),
      expect.any(Number),
      expect.any(Number)
    );
  });
});

describe('iosSink end', () => {
  it('ends with a contentDate not older than the last native write', async () => {
    const writeTime = NOW + 120_000;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(writeTime));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    iosSink.endImmediate();
    await vi.waitFor(() => {
      expect(mockState.ended.length).toBe(1);
    });

    const contentDate = mockState.ended[0]?.contentDate as Date | undefined;
    expect(contentDate).toBeInstanceOf(Date);
    // The snapshot's updatedAt (NOW) is older than the write wall-clock; an end
    // carrying NOW instead would be discarded by ActivityKit.
    expect(contentDate?.getTime()).toBeGreaterThanOrEqual(writeTime);
  });

  it('preserves scope delivery when no activity handle exists', async () => {
    mockState.instances = [];
    delivery.registerScopeTokens();

    iosSink.endImmediate();
    await Promise.resolve();

    expect(mockState.ended.length).toBe(0);
    expect(subscriptions).toEqual(new Set(['scope']));
  });

  it('ends immediately on signed-out with a wall-clock contentDate', async () => {
    // The eligible snapshot's updatedAt is the fixed NOW; the native writes run
    // at the faked later wall-clock, so `end` must carry that write time, not
    // the snapshot's logical updatedAt.
    const terminalTime = NOW + 120_000;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(terminalTime));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    writeSignedOutSnapshotAndEnd();
    await vi.waitFor(() => {
      expect(mockState.ended.length).toBe(1);
    });

    expect(mockState.ended[0]?.policy).toBe('immediate');
    expect(mockState.ended[0]?.contentDate).toBeInstanceOf(Date);
    expect((mockState.ended[0]?.contentDate as Date | undefined)?.getTime()).toBeGreaterThanOrEqual(
      terminalTime
    );
    expect(subscriptions.size).toBe(0);
  });

  it('keeps a retained card registered when publish reuses it after a failed end', () => {
    mockState.startedInfoFailures = 1;
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    expect(mockState.started).toHaveLength(1);
    expect(subscriptions.has('activity')).toBe(true);

    // Native discovery and the cached handle both fail during an end.
    mockState.instancesError = {
      code: 'ERR_ACTIVITY_TRANSIENT',
      message: 'native discovery failed',
    };
    mockState.startedInfoFailures = 1;
    iosSink.publish(snapshotFor([], 1, 'privacy'));
    expect(mockState.started[0]?.ended).toBe(false);
    // The retained card is still live, so a publish-only update must still
    // reach the server through its registered activity token.
    expect(subscriptions.has('activity')).toBe(true);

    mockState.instancesError = null;
    iosSink.publish(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 2));
    expect(mockState.updated.at(-1)).toMatchObject({ running: 2 });
    expect(subscriptions.has('activity')).toBe(true);
  });

  it('keeps a card whose id read fails during an end and ends it once the handle recovers', async () => {
    mockState.startedInfoFailures = 1;
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    expect(mockState.started).toHaveLength(1);

    // Native discovery and the cached handle both fail during the dismissal.
    mockState.instancesError = {
      code: 'ERR_ACTIVITY_TRANSIENT',
      message: 'native discovery failed',
    };
    mockState.startedInfoFailures = 1;
    iosSink.publish(snapshotFor([], 1, 'privacy'));
    expect(mockState.started[0]?.ended).toBe(false);

    // The handle read recovers while discovery still fails: the retained
    // handle is the only path left to release the card.
    mockState.startedInfoFailures = 0;
    iosSink.endImmediate();
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });

    expect(mockState.ended).toHaveLength(1);
    expect(mockState.ended[0]?.policy).toBe('immediate');
  });

  it('ends with the wall-clock of the last publish, not the eligible start', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    const publishTime = NOW + 60_000;
    vi.setSystemTime(new Date(publishTime));
    iosSink.publish(snapshotFor([], 1));
    iosSink.endImmediate();
    await vi.waitFor(() => {
      expect(mockState.ended.length).toBe(1);
    });

    expect(mockState.ended[0]?.policy).toBe('immediate');
    expect((mockState.ended[0]?.contentDate as Date | undefined)?.getTime()).toBeGreaterThanOrEqual(
      publishTime
    );
  });

  it('awaits the in-flight publish update so the end contentDate is not older than the native write', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    // The native update does not settle at the JS publish stamp: ActivityKit
    // stamps its own later wall-clock at native execution. Simulate that gap.
    const update = Promise.withResolvers<undefined>();
    mockState.updatePromise = update.promise;
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1));
    iosSink.publish(snapshotFor([], 2));

    const nativeWriteTime = NOW + 50;
    vi.setSystemTime(new Date(nativeWriteTime));
    update.resolve(undefined);

    iosSink.endImmediate();
    await vi.waitFor(() => {
      expect(mockState.ended.length).toBe(1);
    });

    const contentDate = mockState.ended[0]?.contentDate as Date | undefined;
    expect(contentDate).toBeInstanceOf(Date);
    // The end must not carry the earlier JS publish stamp (NOW), which ActivityKit
    // discards as older than the native write.
    expect(contentDate?.getTime()).toBeGreaterThanOrEqual(nativeWriteTime);
  });

  it('ends once after the pending update when concurrent ends target the same activity', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    const update = Promise.withResolvers<undefined>();
    mockState.updatePromise = update.promise;
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1));
    iosSink.publish(snapshotFor([], 2));
    iosSink.endImmediate();
    iosSink.endImmediate();

    await Promise.resolve();
    expect(mockState.started[0]?.ended).toBe(false);
    expect(mockState.ended).toEqual([]);

    const nativeWriteTime = NOW + 50;
    vi.setSystemTime(new Date(nativeWriteTime));
    update.resolve(undefined);
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });

    expect(mockState.ended).toEqual([
      {
        policy: 'immediate',
        props: expect.objectContaining({ status: 'empty', running: 0 }),
        contentDate: expect.any(Date),
      },
    ]);
    expect((mockState.ended[0]?.contentDate as Date | undefined)?.getTime()).toBeGreaterThanOrEqual(
      nativeWriteTime
    );
  });

  it('cancels a deferred start when the newer snapshot is only idle work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });

    // Work resumed while the ended card waits out its dismissal, so the
    // replacement start is deferred until the card is dismissed.
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 2), CTX);
    // Idle-only work is eligible but must not raise a card, so the newer
    // snapshot drops the deferred start instead of opening a stale card.
    iosSink.startOrUpdate(snapshotFor([{ status: 'idle' }], 3), CTX);
    await vi.advanceTimersByTimeAsync(0);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(1);
  });

  it('cancels a deferred start when publish carries only idle work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 2), CTX);
    // A follow change republishes an idle-only snapshot through `publish` with
    // the publish context; it must drop the deferred start like `startOrUpdate`.
    iosSink.publish(snapshotFor([{ status: 'idle' }], 3), CTX);
    await vi.advanceTimersByTimeAsync(0);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(1);
  });

  it('keeps a new activity and its pending update when an older end finishes', async () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 4), CTX);
    const oldUpdate = Promise.withResolvers<undefined>();
    mockState.updatePromise = oldUpdate.promise;
    iosSink.publish(snapshotFor([{ status: 'busy' }], 5));
    iosSink.publish(snapshotFor([], 6));
    iosSink.endImmediate();

    const newSnapshot = snapshotFor([{ status: 'question' }], 0);
    iosSink.publish(newSnapshot);
    iosSink.startOrUpdate(newSnapshot, CTX);
    const newUpdate = Promise.withResolvers<undefined>();
    mockState.updatePromise = newUpdate.promise;
    iosSink.startOrUpdate(snapshotFor([{ status: 'question' }, { status: 'question' }], 1), CTX);

    oldUpdate.resolve(undefined);
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });

    // The replacement waits behind the older card's dismissal, so it opens on
    // the newest counts instead of raising the stale ones and updating after.
    expect(mockState.started).toMatchObject([
      { ended: true, props: { status: 'empty', running: 0, needsInput: 0 } },
      { ended: false, props: { status: 'happy', running: 0, needsInput: 2 } },
    ]);

    // The older end must not reset the new revision or forget its pending update.
    mockState.updatePromise = null;
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.endImmediate();
    await Promise.resolve();
    expect(mockState.started[1]?.ended).toBe(false);

    newUpdate.resolve(undefined);
    await vi.waitFor(() => {
      expect(mockState.started[1]?.ended).toBe(true);
    });
    expect(mockState.started).toMatchObject([
      { ended: true, props: { status: 'empty', running: 0, needsInput: 0 } },
      { ended: true, props: { status: 'happy', running: 0, needsInput: 2 } },
    ]);
  });

  it('ends with the terminal props and a fresh date after a pending update rejects', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    const update = Promise.withResolvers<undefined>();
    mockState.updatePromise = update.promise;
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1));
    iosSink.publish(snapshotFor([], 2));
    iosSink.endImmediate();

    const failureTime = NOW + 50;
    vi.setSystemTime(new Date(failureTime));
    update.reject(new Error('Native update failed'));
    await vi.waitFor(() => {
      expect(mockState.started[0]?.ended).toBe(true);
    });

    expect(mockState.started[0]?.props).toMatchObject({ status: 'empty', running: 0 });
    expect((mockState.ended[0]?.contentDate as Date | undefined)?.getTime()).toBeGreaterThanOrEqual(
      failureTime
    );
  });

  it('adopts and ends a leftover activity when the handle is null after restart', async () => {
    mockState.instances = [
      {
        getPushToken: vi.fn().mockResolvedValue(null),
        update: (next: unknown) => {
          mockState.updated.push(next);
        },
        end: (policy: unknown, props?: unknown, contentDate?: unknown) =>
          mockState.ended.push({ policy, props, contentDate }),
      },
    ];

    iosSink.endImmediate();

    await vi.waitFor(() => {
      expect(mockState.ended.length).toBe(1);
    });
    expect(mockState.ended[0]?.policy).toBe('immediate');
    expect(subscriptions.has('activity')).toBe(false);
  });

  it('ends the native activity even when its token lookup rejects', async () => {
    mockState.instances = [
      {
        getPushToken: vi.fn().mockRejectedValue(new Error('native token unavailable')),
        end: (policy: unknown, props?: unknown, contentDate?: unknown) =>
          mockState.ended.push({ policy, props, contentDate }),
      },
    ];
    delivery.registerScopeTokens();

    iosSink.endImmediate();
    await vi.waitFor(() => {
      expect(mockState.ended.length).toBe(1);
    });

    expect(mockState.ended[0]?.policy).toBe('immediate');
    expect(subscriptions).toEqual(new Set(['scope']));
  });

  it('submits terminal content and native dismissal without running the publisher timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const publisher = new GlanceablePublisher({ sinks: [iosSink], now: () => NOW });
    publisher.handleSessions([{ status: 'busy' }], CTX);
    publisher.handleSessions([], CTX);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toMatchObject([
      {
        ended: true,
        dismissAt: NOW + 8000,
        props: { status: 'empty', running: 0, needsInput: 0, idle: 0 },
      },
    ]);
    expect(subscriptions).toEqual(new Set(['scope']));
    publisher.dispose();
  });

  it('keeps the full native terminal window after a delayed update', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }]), CTX);
    const update = Promise.withResolvers<undefined>();
    mockState.updatePromise = update.promise;
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1));
    iosSink.publish(snapshotFor([], 2));
    vi.setSystemTime(NOW + 60_000);
    update.resolve(undefined);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started[0]).toMatchObject({
      ended: true,
      dismissAt: NOW + 68_000,
      props: { status: 'empty', running: 0 },
    });
    expect(mockState.ended[0]?.contentDate).toEqual(new Date(NOW + 60_000));
  });

  it('keeps fresh work after an older native dismissal and an older publisher timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const older = new GlanceablePublisher({ sinks: [iosSink], now: () => NOW });
    older.handleSessions([{ status: 'busy' }], CTX);
    older.handleSessions([], CTX);
    await iosSink.waitForNativeTerminal?.();
    const newer = new GlanceablePublisher({ sinks: [iosSink], now: () => NOW + 1 });
    newer.handleSessions([{ status: 'question' }], CTX);
    await vi.advanceTimersByTimeAsync(8000);

    expect(
      mockState.started.filter(state => state.dismissAt === null || state.dismissAt > Date.now())
    ).toMatchObject([{ ended: false, props: { status: 'happy', needsInput: 1, running: 0 } }]);
    expect(subscriptions).toEqual(new Set(['scope', 'activity']));
    older.dispose();
    newer.dispose();
  });

  it.each(['privacy', 'signed_out'] as const)(
    'dismisses retained terminal handles immediately for %s',
    async status => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }]), CTX);
      iosSink.publish(snapshotFor([], 1));
      await iosSink.waitForNativeTerminal?.();
      expect(mockState.started[0]?.dismissAt).toBe(NOW + 8000);

      iosSink.publish(snapshotFor([], 2, status));
      iosSink.endImmediate();
      await iosSink.waitForNativeTerminal?.();
      expect(mockState.started[0]).toMatchObject({
        dismissAt: NOW,
        props: { status, running: 0, needsInput: 0, idle: 0 },
      });
    }
  );

  it.each(['privacy', 'signed_out'] as const)(
    'removes adopted work as well as a retained terminal handle for %s',
    async status => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }]), CTX);
      iosSink.publish(snapshotFor([], 1));
      await iosSink.waitForNativeTerminal?.();

      let visible = true;
      let content: Partial<GlanceableLiveActivityContentState> = { status: 'happy', running: 4 };
      mockState.instances.push({
        getPushToken: vi.fn().mockResolvedValue('adopted-token'),
        end: (
          policy: 'immediate' | { after: Date },
          props?: Partial<GlanceableLiveActivityContentState>
        ) => {
          visible = policy !== 'immediate';
          content = props ?? {};
        },
      });
      iosSink.publish(snapshotFor([], 2, status));
      await iosSink.waitForNativeTerminal?.();

      expect(visible).toBe(false);
      expect(content).toMatchObject({ status, running: 0, needsInput: 0, idle: 0 });
      expect(mockState.started[0]?.dismissAt).toBe(NOW);
    }
  );

  it('registers the update token of a card this process did not start', async () => {
    const ended: string[] = [];
    // Two cards a server that could never reach the first one raised by push.
    for (const name of ['first', 'second']) {
      mockState.instances.push({
        getPushToken: vi.fn().mockResolvedValue(`${name}-token`),
        end: () => ended.push(name),
      });
    }

    adoptNativeActivity(snapshotFor([{ status: 'busy' }]), CTX);
    await iosSink.waitForNativeTerminal?.();

    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
    expect(subscriptions).toContain('activity');
    // Whichever one survives, the Lock Screen is left holding exactly one card.
    expect(ended).toHaveLength(1);
  });

  it('registers nothing when no card is on screen', () => {
    adoptNativeActivity(snapshotFor([{ status: 'busy' }]), CTX);

    expect(delivery.registerTokens).not.toHaveBeenCalled();
    expect(mockState.started).toEqual([]);
  });

  it('leaves a card alone while the in-app switch is off', () => {
    setLiveActivityEnabledValue(false);
    mockState.instances.push({ getPushToken: vi.fn().mockResolvedValue('token'), end: vi.fn() });

    adoptNativeActivity(snapshotFor([{ status: 'busy' }]), CTX);

    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });

  it('leaves a card alone while the system switch disallows Live Activities', () => {
    mockState.systemAllows = false;
    mockState.instances.push({ getPushToken: vi.fn().mockResolvedValue('token'), end: vi.fn() });

    adoptNativeActivity(snapshotFor([{ status: 'busy' }]), CTX);

    expect(delivery.registerTokens).not.toHaveBeenCalled();
    expect(getActivityKitDenied()).toBe(true);
  });

  it('supersedes a pending terminal intent without ending new-scope work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }]), CTX);
    const update = Promise.withResolvers<undefined>();
    mockState.updatePromise = update.promise;
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1));
    iosSink.publish(snapshotFor([], 2));
    iosSink.publish(snapshotFor([], 3, 'privacy'));
    iosSink.endImmediate();

    mockState.updatePromise = null;
    const ctx = { userId: 'u2', organizationId: 'new-org' };
    const fresh = buildGlanceableSnapshot({
      ...ctx,
      sessions: [{ status: 'question' }],
      now: NOW + 1,
    });
    iosSink.publish(fresh);
    iosSink.startOrUpdate(fresh, ctx);
    update.resolve(undefined);
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.ended).toMatchObject([
      {
        policy: 'immediate',
        props: { status: 'privacy', running: 0, needsInput: 0 },
      },
    ]);
    expect(mockState.started).toMatchObject([
      { ended: true, dismissAt: NOW, props: { status: 'privacy' } },
      { ended: false, dismissAt: null, props: { status: 'happy', needsInput: 1 } },
    ]);
    expect(subscriptions).toEqual(new Set(['scope', 'activity']));
  });

  it('carries the wait only while a row needs input', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const waited = new Date(NOW - 600_000).toISOString();
    const publisher = new GlanceablePublisher({ sinks: [iosSink], now: () => Date.now() });
    publisher.handleSessions([{ status: 'question', statusUpdatedAt: waited }], CTX);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockState.started).toMatchObject([
      { ended: false, props: { needsInput: 1, needsInputSince: waited } },
    ]);

    // The wait clears with the state it described; it is read from the rows, so
    // no stale anchor survives the transition to work that needs nothing.
    vi.setSystemTime(NOW + 60_000);
    publisher.handleSessions([{ status: 'busy' }], CTX);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockState.started).toMatchObject([
      { ended: false, props: { running: 1, needsInput: 0, needsInputSince: null } },
    ]);
    publisher.dispose();
  });
});

describe('iosSink widget publish', () => {
  it.each([
    ['happy', snapshotFor([{ status: 'busy' }], 0)],
    ['stale', snapshotFor([{ status: 'busy' }], 0, 'stale')],
  ] as const)(
    'expires %s accessory counts while retaining last-known Home work',
    (_label, snapshot) => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);

      iosSink.publish(snapshot);

      expect(mockState.snapshots.length).toBe(1);
      expect(mockState.timeline[0]?.props).toMatchObject({
        primaryCount: 1,
        primaryKind: 'running',
      });
      const expired = mockState.timeline.find(
        entry => entry.date.getTime() === Date.parse(snapshot.expiresAt)
      );
      expect(expired).toBeDefined();

      const expiredProps = expired?.props as GlanceableViewProps;
      expect(expiredProps.countLines).toEqual([]);
      expect(expiredProps.primaryCount).toBe(0);
      expect(expiredProps.statusLine).toBe('Status expired');
      // Omitted, not null: UserDefaults rejects a null value. See toWidgetProps.
      expect(expiredProps.primaryKind).toBeUndefined();
      expect(expiredProps.home).toMatchObject({
        primaryKind: 'running',
        primaryCount: 1,
        stale: true,
        checkedAt: snapshot.updatedAt,
        canCreate: true,
      });
    }
  );

  it('stops calling happy counts current once a stale window passes with no refresh', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const snapshot = snapshotFor([{ status: 'busy' }]);

    iosSink.publish(snapshot);

    // WidgetKit owns this clock: the app may be force quit, and then no
    // background wake ever arrives to correct the frame it is showing.
    const local = new Date(NOW);
    const midnight = new Date(local.getFullYear(), local.getMonth(), local.getDate() + 1).getTime();
    const expected = [
      ...new Set([NOW, NOW + GLANCEABLE_STALE_MS, Date.parse(snapshot.expiresAt), midnight]),
    ]
      .filter(time => time >= NOW)
      // eslint-disable-next-line unicorn/no-array-sort -- local array owned by this test
      .sort((left, right) => left - right);
    expect(mockState.timeline.map(entry => entry.date.getTime())).toEqual(expected);
    const stale = mockState.timeline.find(
      entry => entry.date.getTime() === NOW + GLANCEABLE_STALE_MS
    );
    expect(stale?.props).toMatchObject({
      statusLine: "Can't update now",
      primaryCount: 1,
      primaryKind: 'running',
    });
  });

  it('emits scheduled-agent and local-midnight frames for offline aging', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const agentAt = NOW + 3 * 60 * 60 * 1000;
    const snapshot = snapshotFor([{ status: 'busy' }]);
    rememberHomeWidgetData({
      snapshot,
      details: {
        ...emptyHomeWidgetDetails(),
        scheduledAgents: [{ title: 'Later', scheduledAt: new Date(agentAt).toISOString() }],
      },
    });

    iosSink.publish(snapshot);

    const local = new Date(NOW);
    const midnight = new Date(local.getFullYear(), local.getMonth(), local.getDate() + 1).getTime();
    const times = mockState.timeline.map(entry => entry.date.getTime());
    expect(times).toContain(agentAt);
    expect(times).toContain(midnight);
  });

  it('keeps Home empty rather than replacing it with an activity-expired message', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);

    iosSink.publish(snapshotFor([]));

    expect(
      mockState.timeline.every(
        entry => (entry.props as GlanceableViewProps).home?.primaryCount === 0
      )
    ).toBe(true);
    expect(
      (mockState.timeline.at(-1)?.props as GlanceableViewProps | undefined)?.home?.status
    ).toBe('empty');
    expect(mockState.timeline[0]?.props).toMatchObject({ statusLine: 'No agents waiting' });
  });

  it.each([
    ['signed_out', 'Sign in to see agents'],
    ['privacy', 'Open Kilo to see agents'],
  ] as const)('keeps %s copy after a previous active timeline expires', (status, statusLine) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const active = snapshotFor([{ status: 'busy' }]);
    iosSink.publish(active);
    expect(mockState.timeline[0]?.props).toMatchObject({ primaryCount: 1 });

    const terminalTime = NOW + 60_000;
    vi.setSystemTime(terminalTime);
    const terminal = buildGlanceableSnapshot({
      ...CTX,
      sessions: [],
      now: terminalTime,
      previousRevision: active.revision,
      status,
    });
    iosSink.publish(terminal);

    for (const time of [
      terminalTime,
      Date.parse(active.expiresAt),
      Date.parse(terminal.expiresAt),
      Date.parse(terminal.expiresAt) + 1,
    ]) {
      vi.setSystemTime(time);
      const visible = mockState.timeline.findLast(entry => entry.date.getTime() <= Date.now());
      expect(visible?.props).toMatchObject({
        statusLine,
        countLines: [],
        primaryCount: 0,
      });
      expect(Object.values(visible?.props ?? {})).not.toContain(null);
    }
    expect(mockState.timeline).toHaveLength(1);
  });

  it('keeps the signed-out frame after the credential clear deletes the timeline', async () => {
    let releaseClear: () => void = () => undefined;
    mockClearWidgetCredential.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseClear = resolve;
        })
    );
    const signedOut = snapshotFor([], 0, 'signed_out');
    iosSink.publish(signedOut);
    expect(mockState.snapshots).toHaveLength(1);
    // The clear's deletion lands after the frame above: it waits for the
    // push-token unregister, so WidgetKit is left with no timeline and would
    // fall back to the neutral placeholder.
    mockState.timeline = [];
    releaseClear();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.snapshots).toHaveLength(2);
    expect(mockState.snapshots.at(-1)).toMatchObject({ home: { status: 'signed_out' } });
    expect(mockState.timeline).toHaveLength(1);
    expect(mockState.timeline[0]?.props).toMatchObject({ home: { status: 'signed_out' } });
  });

  it('restores the signed-out frame again when a second sign-out clear deletes the timeline later', async () => {
    mockClearWidgetCredential.mockResolvedValueOnce(undefined);
    iosSink.publish(snapshotFor([], 0, 'signed_out'));
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.snapshots).toHaveLength(2);

    // Later in sign-out, the mount's `!signedIn` effect runs a second native
    // clear after the token flips, deleting the timeline again.
    mockState.timeline = [];
    notifyMockClearListeners();
    expect(mockState.snapshots).toHaveLength(3);
    expect(mockState.snapshots.at(-1)).toMatchObject({ home: { status: 'signed_out' } });
    expect(mockState.timeline).toHaveLength(1);
    expect(mockState.timeline[0]?.props).toMatchObject({ home: { status: 'signed_out' } });
  });

  it('still restores the signed-out frame when the initial updateSnapshot throws', async () => {
    let releaseClear: () => void = () => undefined;
    mockClearWidgetCredential.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseClear = resolve;
        })
    );
    const updateSpy = vi.spyOn(ActiveAgentsWidget, 'updateSnapshot').mockImplementationOnce(() => {
      throw new Error('UpdatedTimelineWithoutLayout');
    });
    try {
      expect(() => {
        iosSink.publish(snapshotFor([], 0, 'signed_out'));
      }).toThrow('UpdatedTimelineWithoutLayout');
    } finally {
      updateSpy.mockRestore();
    }
    expect(mockState.snapshots).toHaveLength(0);
    releaseClear();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.snapshots).toHaveLength(1);
    expect(mockState.snapshots[0]).toMatchObject({ home: { status: 'signed_out' } });
  });

  it('does not overwrite a newer content publish when the credential clear finishes later', async () => {
    let releaseClear: () => void = () => undefined;
    mockClearWidgetCredential.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseClear = resolve;
        })
    );
    // Org switch: publishes a privacy blank, then the new scope publishes live
    // counts before the native credential clear finishes awaiting unregister.
    iosSink.publish(snapshotFor([], 0, 'privacy'));
    iosSink.publish(snapshotFor([{ status: 'busy' }], 0));
    expect(mockState.snapshots).toHaveLength(2);
    releaseClear();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.snapshots).toHaveLength(2);
    expect(mockState.snapshots.at(-1)).toMatchObject({ home: { status: 'content' } });
    expect(mockState.timeline[0]?.props).toMatchObject({ home: { status: 'content' } });
  });

  it('contains native errors during delayed terminal frame restore without unhandled rejections', async () => {
    mockClearWidgetCredential.mockRejectedValueOnce(new Error('clear unavailable'));
    iosSink.publish(snapshotFor([], 0, 'signed_out'));
    await Promise.resolve();
    await Promise.resolve();
    expect(mockState.snapshots).toHaveLength(1);

    let releaseClear: () => void = () => undefined;
    mockClearWidgetCredential.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseClear = resolve;
        })
    );
    iosSink.publish(snapshotFor([], 0, 'signed_out'));
    const updateSpy = vi.spyOn(ActiveAgentsWidget, 'updateSnapshot').mockImplementationOnce(() => {
      throw new Error('UpdatedTimelineWithoutLayout');
    });
    try {
      releaseClear();
      await Promise.resolve();
      await Promise.resolve();
      expect(updateSpy).toHaveBeenCalledTimes(1);
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('publishes the four-state widget props', () => {
    const cases: [GlanceableAgentsSnapshot, string, number, boolean][] = [
      // The empty surface is the one that offers `New agent`, so its copy says
      // that instead of the generic no-work copy.
      [snapshotFor([], 0), 'No agents waiting', 0, false],
      // Stale draws rows, and all three draw whenever rows draw, so the
      // surface never reflows as work moves between states.
      [snapshotFor([{ status: 'busy' }], 0, 'stale'), "Can't update now", 4, true],
      [snapshotFor([], 0, 'expired'), 'Status expired', 0, false],
      [snapshotFor([], 0, 'signed_out'), 'Sign in to see agents', 0, false],
      [snapshotFor([], 0, 'privacy'), 'Open Kilo to see agents', 0, false],
    ];
    for (const [snapshot, statusLine, counts, hasPrimary] of cases) {
      iosSink.publish(snapshot);
      const props = mockState.snapshots.at(-1) as Partial<GlanceableViewProps>;
      expect(props.statusLine).toBe(statusLine);
      expect(props.countLines).toHaveLength(counts);
      expect(props.primaryKind === undefined).toBe(!hasPrimary);
    }
  });
});

describe('iosSink followed sessions', () => {
  afterEach(() => {
    setFollowedSessionsSource(null);
  });

  const ACCOUNT_A = { userId: 'u1', organizationId: 'org-a' };

  function startableSnapshotForAccount(userId: string, organizationId: string, revision = 0) {
    return buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId,
      organizationId,
      now: NOW,
      previousRevision: revision,
    });
  }

  it.each([
    ['sign-out', writeSignedOutSnapshotAndEnd],
    ['privacy switch', writePrivacySnapshotAndEnd],
  ] as const)(
    'does not reuse the ended account context when a follow change republishes after %s',
    async (_label, endForTerminal) => {
      iosSink.startOrUpdate(startableSnapshotForAccount('u1', 'org-a', 0), ACCOUNT_A);
      endForTerminal();
      await iosSink.waitForNativeTerminal?.();

      const accountB = startableSnapshotForAccount('u2', 'org-b', 1);
      _setLastGlanceableSnapshotForTests(accountB);
      republishAggregateCard();

      expect(mockState.started).toHaveLength(1);
      expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
      expect(delivery.registerTokens).not.toHaveBeenCalledWith(
        accountB,
        expect.anything(),
        expect.anything(),
        expect.anything()
      );
    }
  );

  it('does not reuse the account context when a terminal publish clears the card without endImmediate', async () => {
    iosSink.startOrUpdate(startableSnapshotForAccount('u1', 'org-a', 0), ACCOUNT_A);
    iosSink.publish(snapshotFor([], 1, 'privacy'));
    await iosSink.waitForNativeTerminal?.();

    const accountB = startableSnapshotForAccount('u2', 'org-b', 2);
    _setLastGlanceableSnapshotForTests(accountB);
    republishAggregateCard();

    expect(mockState.started).toHaveLength(1);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
  });

  it('does not reuse the account context after endImmediate', async () => {
    iosSink.startOrUpdate(startableSnapshotForAccount('u1', 'org-a', 0), ACCOUNT_A);
    iosSink.endImmediate();
    await iosSink.waitForNativeTerminal?.();

    const accountB = startableSnapshotForAccount('u2', 'org-b', 1);
    _setLastGlanceableSnapshotForTests(accountB);
    republishAggregateCard();

    expect(mockState.started).toHaveLength(1);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
  });

  it('keeps the same-scope context across endImmediate so a follow republish after switch-off can raise the card', async () => {
    iosSink.startOrUpdate(startableSnapshotForAccount('u1', 'org-a', 0), ACCOUNT_A);
    iosSink.endImmediate();
    await iosSink.waitForNativeTerminal?.();

    const sameScope = startableSnapshotForAccount('u1', 'org-a', 1);
    _setLastGlanceableSnapshotForTests(sameScope);
    republishAggregateCard();
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(2);
    expect(delivery.registerTokens).toHaveBeenLastCalledWith(
      sameScope,
      'org-a',
      'u1',
      expect.anything()
    );
  });

  it('drops the context on a terminal publish even when updateSnapshot throws', async () => {
    iosSink.startOrUpdate(startableSnapshotForAccount('u1', 'org-a', 0), ACCOUNT_A);
    // End the card first so a retained context would let the republish raise
    // a new one.
    iosSink.publish(snapshotFor([], 1));
    await iosSink.waitForNativeTerminal?.();
    const updateSpy = vi.spyOn(ActiveAgentsWidget, 'updateSnapshot').mockImplementationOnce(() => {
      throw new Error('UpdatedTimelineWithoutLayout');
    });
    try {
      expect(() => {
        iosSink.publish(snapshotFor([], 2, 'privacy'));
      }).toThrow('UpdatedTimelineWithoutLayout');
    } finally {
      updateSpy.mockRestore();
    }

    const sameScope = startableSnapshotForAccount('u1', 'org-a', 3);
    _setLastGlanceableSnapshotForTests(sameScope);
    republishAggregateCard();

    expect(mockState.started).toHaveLength(1);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
  });

  it('keeps the current scope context after a non-terminal dismissal for a same-scope republish', async () => {
    iosSink.startOrUpdate(startableSnapshotForAccount('u1', 'org-a', 0), ACCOUNT_A);
    iosSink.publish(snapshotFor([], 1));
    await iosSink.waitForNativeTerminal?.();

    const sameScope = startableSnapshotForAccount('u1', 'org-a', 2);
    _setLastGlanceableSnapshotForTests(sameScope);
    republishAggregateCard();
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toHaveLength(2);
    expect(delivery.registerTokens).toHaveBeenLastCalledWith(
      sameScope,
      'org-a',
      'u1',
      expect.anything()
    );
  });

  it('updates only the Live Activity on a follow-change republish', () => {
    const snapshot = startableSnapshotForAccount('u1', 'org-a', 0);
    iosSink.publish(snapshot, ACCOUNT_A);
    const snapshotsBefore = mockState.snapshots.length;
    const timelineBefore = mockState.timeline;
    const updatesBefore = mockState.updated.length;

    _setLastGlanceableSnapshotForTests(startableSnapshotForAccount('u1', 'org-a', 1));
    republishAggregateCard();

    expect(mockState.updated.length).toBeGreaterThan(updatesBefore);
    expect(mockState.snapshots).toHaveLength(snapshotsBefore);
    expect(mockState.timeline).toBe(timelineBefore);
  });

  it('clears the retained context when a republish sees a terminal snapshot', async () => {
    iosSink.startOrUpdate(startableSnapshotForAccount('u1', 'org-a', 0), ACCOUNT_A);
    _setLastGlanceableSnapshotForTests(
      buildGlanceableSnapshot({
        sessions: [],
        userId: 'u1',
        organizationId: 'org-a',
        now: NOW,
        previousRevision: 1,
        status: 'privacy',
      })
    );
    republishAggregateCard();
    await iosSink.waitForNativeTerminal?.();

    _setLastGlanceableSnapshotForTests(startableSnapshotForAccount('u1', 'org-a', 2));
    republishAggregateCard();

    expect(mockState.started).toHaveLength(1);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
  });

  it('draws the wait and wake times of the sessions it still counts, not the followed ones', () => {
    const rows = [
      {
        id: 'followed',
        status: 'permission',
        statusUpdatedAt: new Date(NOW - 60 * 60_000).toISOString(),
      },
      {
        id: 'other',
        status: 'question',
        statusUpdatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      },
      {
        id: 'followed-wake',
        status: 'scheduled',
        scheduledAt: new Date(NOW + 30 * 60_000).toISOString(),
      },
      {
        id: 'other-wake',
        status: 'scheduled',
        scheduledAt: new Date(NOW + 90 * 60_000).toISOString(),
      },
    ];
    setFollowedSessionsSource({
      ids: () => ['followed', 'followed-wake'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 1, idle: 0, scheduled: 1 }),
    });
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);

    iosSink.startOrUpdate(snapshot, CTX);

    expect(mockState.started[0]?.props).toMatchObject({
      needsInput: 1,
      needsApproval: 0,
      scheduled: 1,
      needsInputSince: rows[1]?.statusUpdatedAt,
      scheduledAt: rows[3]?.scheduledAt,
    });
  });

  it('reconciles followed sessions once per publish that starts the card', () => {
    const rows = [
      { id: 'followed', status: 'busy' },
      { id: 'other', status: 'busy' },
    ];
    const ids = vi.fn(() => ['followed']);
    const counts = vi.fn(() => ({
      running: 1,
      needsInput: 0,
      needsApproval: 0,
      idle: 0,
      scheduled: 0,
    }));
    setFollowedSessionsSource({ ids, counts });
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);

    iosSink.publish(snapshot, CTX);

    expect(mockState.started).toHaveLength(1);
    expect(mockState.started[0]?.props).toMatchObject({ running: 1 });
    expect(counts).toHaveBeenCalledTimes(1);
    expect(ids).toHaveBeenCalledTimes(1);
  });

  it('republishes the reduced card for a same-revision follow change', () => {
    const rows = [
      { id: 'followed', status: 'busy' },
      { id: 'other', status: 'busy' },
    ];
    setFollowedSessionsSource({
      ids: () => [],
      counts: () => ({ running: 0, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
    });
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);
    writeGlanceableFrame([iosSink], snapshot, CTX);
    expect(mockState.started[0]?.props).toMatchObject({ running: 2 });
    mockState.updated.length = 0;

    setFollowedSessionsSource({
      ids: () => ['followed'],
      counts: () => ({ running: 1, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
    });
    _setLastGlanceableSnapshotForTests(snapshot);
    republishAggregateCard();

    expect(mockState.updated.length).toBeGreaterThan(0);
    expect(mockState.updated.at(-1)).toMatchObject({ running: 1 });
  });

  it('does not reuse cached rows when a same-count snapshot carries a different wait time', () => {
    const cachedRows = [
      {
        id: 'followed',
        status: 'permission',
        statusUpdatedAt: new Date(NOW - 60 * 60_000).toISOString(),
      },
      {
        id: 'other',
        status: 'question',
        statusUpdatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      },
    ];
    const deliveredRows = [
      {
        id: 'followed',
        status: 'permission',
        statusUpdatedAt: new Date(NOW - 30 * 60_000).toISOString(),
      },
      {
        id: 'other',
        status: 'question',
        statusUpdatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      },
    ];
    setFollowedSessionsSource({
      ids: () => ['followed'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 1, idle: 0, scheduled: 0 }),
    });
    const cached = buildGlanceableSnapshot({
      sessions: cachedRows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(cached.scopeKey, cachedRows);
    const delivered = buildGlanceableSnapshot({
      sessions: deliveredRows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: cached.revision,
    });

    iosSink.startOrUpdate(delivered, CTX);

    expect(mockState.started[0]?.props).toMatchObject({
      needsInput: 1,
      needsInputSince: delivered.needsInputSince,
    });
  });

  it('does not reuse cached rows when a same-count snapshot carries a different approval count', () => {
    const cachedRows = [
      {
        id: 'followed',
        status: 'question',
        statusUpdatedAt: new Date(NOW - 60 * 60_000).toISOString(),
      },
      {
        id: 'other',
        status: 'question',
        statusUpdatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      },
    ];
    const deliveredRows = [
      {
        id: 'followed',
        status: 'permission',
        statusUpdatedAt: new Date(NOW - 60 * 60_000).toISOString(),
      },
      {
        id: 'other',
        status: 'permission',
        statusUpdatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      },
    ];
    setFollowedSessionsSource({
      ids: () => ['followed'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 0, idle: 0, scheduled: 0 }),
    });
    const cached = buildGlanceableSnapshot({
      sessions: cachedRows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(cached.scopeKey, cachedRows);
    const delivered = buildGlanceableSnapshot({
      sessions: deliveredRows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: cached.revision,
    });

    iosSink.startOrUpdate(delivered, CTX);

    expect(mockState.started[0]?.props).toMatchObject({
      needsInput: 1,
      needsApproval: 2,
    });
  });

  it('replaces the recorded waiting ask with an unfollowed session after following the active ask', () => {
    const rows = [
      {
        id: 'followed',
        status: 'permission',
        connectionId: CLOUD_AGENT_CONNECTION_ID,
        cloudAgentSessionId: 'agent_followed',
        statusUpdatedAt: new Date(NOW - 120_000).toISOString(),
      },
      {
        id: 'remaining',
        status: 'question',
        statusUpdatedAt: new Date(NOW - 60_000).toISOString(),
      },
    ];
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);
    iosSink.publish(snapshot, CTX);
    recordWaitingAsk({
      kiloSessionId: 'followed',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: snapshot.scopeKey,
      organizationId: null,
      userId: 'u1',
      recordedAt: NOW,
      statusUpdatedAt: rows[0]?.statusUpdatedAt ?? null,
      boundPermissionId: 'perm_followed',
      cloudAgentSessionId: 'agent_followed',
    });
    setFollowedSessionsSource({
      ids: () => ['followed'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 1, idle: 0, scheduled: 0 }),
    });
    _setLastGlanceableSnapshotForTests(snapshot);

    republishAggregateCard();

    expect(getWaitingAsk()).toMatchObject({
      kiloSessionId: 'remaining',
      status: 'question',
      isCloudAgent: false,
      boundPermissionId: null,
    });
    expect(mockState.updated.at(-1)).toMatchObject({ needsInput: 1, canApprove: false });
  });

  it('clears the recorded waiting ask when following the only waiting session', () => {
    const rows = [
      { id: 'followed', status: 'permission', connectionId: CLOUD_AGENT_CONNECTION_ID },
    ];
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);
    iosSink.publish(snapshot, CTX);
    recordWaitingAsk({
      kiloSessionId: 'followed',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: snapshot.scopeKey,
      organizationId: null,
      userId: 'u1',
      recordedAt: NOW,
      statusUpdatedAt: null,
      boundPermissionId: 'perm_followed',
    });
    setFollowedSessionsSource({
      ids: () => ['followed'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 1, idle: 0, scheduled: 0 }),
    });
    _setLastGlanceableSnapshotForTests(snapshot);

    republishAggregateCard();

    expect(getWaitingAsk()).toBeNull();
  });

  it('preserves the recorded waiting ask and binding when following another session', () => {
    const rows = [
      { id: 'waiting', status: 'permission', connectionId: CLOUD_AGENT_CONNECTION_ID },
      { id: 'busy', status: 'busy' },
    ];
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);
    iosSink.publish(snapshot, CTX);
    recordWaitingAsk({
      kiloSessionId: 'waiting',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: snapshot.scopeKey,
      organizationId: null,
      userId: 'u1',
      recordedAt: NOW,
      statusUpdatedAt: null,
      boundPermissionId: 'perm_waiting',
    });
    setFollowedSessionsSource({
      ids: () => ['busy'],
      counts: () => ({ running: 1, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
    });
    _setLastGlanceableSnapshotForTests(snapshot);

    republishAggregateCard();

    expect(getWaitingAsk()).toMatchObject({
      kiloSessionId: 'waiting',
      boundPermissionId: 'perm_waiting',
    });
  });

  it('reselects an unfollowed waiting session when it returns to the candidate pool', () => {
    const rows = [
      {
        id: 'older',
        status: 'permission',
        statusUpdatedAt: new Date(NOW - 120_000).toISOString(),
      },
      {
        id: 'newer',
        status: 'question',
        statusUpdatedAt: new Date(NOW - 60_000).toISOString(),
      },
    ];
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);
    setFollowedSessionsSource({
      ids: () => ['older'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 0, idle: 0, scheduled: 0 }),
    });
    iosSink.publish(snapshot, CTX);
    recordWaitingAsk({
      kiloSessionId: 'newer',
      status: 'question',
      isCloudAgent: false,
      scopeKey: snapshot.scopeKey,
      organizationId: null,
      userId: 'u1',
      recordedAt: NOW,
      statusUpdatedAt: rows[1]?.statusUpdatedAt ?? null,
      boundPermissionId: null,
    });
    setFollowedSessionsSource({
      ids: () => [],
      counts: () => ({ running: 0, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
    });
    _setLastGlanceableSnapshotForTests(snapshot);

    republishAggregateCard();

    expect(getWaitingAsk()).toMatchObject({
      kiloSessionId: 'older',
      status: 'permission',
      boundPermissionId: null,
    });
  });

  it('only clears a followed ask from a stale snapshot without selecting a new one', () => {
    const rows = [
      { id: 'followed', status: 'permission', connectionId: CLOUD_AGENT_CONNECTION_ID },
      { id: 'other', status: 'question' },
    ];
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
      status: 'stale',
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);
    setFollowedSessionsSource({
      ids: () => ['followed'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 1, idle: 0, scheduled: 0 }),
    });
    recordWaitingAsk({
      kiloSessionId: 'other',
      status: 'question',
      isCloudAgent: false,
      scopeKey: snapshot.scopeKey,
      organizationId: null,
      userId: 'u1',
      recordedAt: NOW,
      statusUpdatedAt: null,
      boundPermissionId: null,
    });
    _setLastGlanceableSnapshotForTests(snapshot);

    republishAggregateCard();

    expect(getWaitingAsk()).toMatchObject({ kiloSessionId: 'other' });

    recordWaitingAsk({
      kiloSessionId: 'followed',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: snapshot.scopeKey,
      organizationId: null,
      userId: 'u1',
      recordedAt: NOW,
      statusUpdatedAt: null,
      boundPermissionId: 'perm_followed',
    });
    republishAggregateCard();

    expect(getWaitingAsk()).toBeNull();
  });

  it('keeps Home widget action feedback when the followed aggregate card has no needs-input work', () => {
    const rows = [{ id: 'followed', status: 'permission' }];
    setFollowedSessionsSource({
      ids: () => ['followed'],
      counts: () => ({ running: 0, needsInput: 1, needsApproval: 1, idle: 0, scheduled: 0 }),
    });
    const snapshot = buildGlanceableSnapshot({
      sessions: rows,
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberSnapshotRows(snapshot.scopeKey, rows);
    recordWaitingAsk({
      kiloSessionId: 'followed',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: snapshot.scopeKey,
      organizationId: null,
      userId: 'u1',
      recordedAt: NOW,
      statusUpdatedAt: null,
      boundPermissionId: 'perm_1',
    });
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: 'couldNotApprove' });

    iosSink.publish(snapshot, CTX);

    expect(getSurfaceExtras().actionFeedback).toBe('couldNotApprove');
  });
});

describe('iosSink Live Activity content-state', () => {
  it('ends with empty content-state without starting a second activity', async () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([], 1));
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.started).toMatchObject([
      {
        ended: true,
        props: { status: 'empty', running: 0, needsInput: 0, idle: 0 },
      },
    ]);
  });

  it('mirrors the stale content-state with counts onto the Live Activity', () => {
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([{ status: 'busy' }], 1, 'stale'));

    expect(mockState.started.length).toBe(1);
    const updated = mockState.updated.at(-1) as GlanceableLiveActivityContentState | undefined;
    expect(updated?.status).toBe('stale');
    expect(updated?.running).toBe(1);
  });

  it('adopts and updates a leftover activity from publish when the handle is null', () => {
    mockState.instances = [
      {
        update: (next: unknown) => {
          mockState.updated.push(next);
        },
      },
    ];

    iosSink.publish(snapshotFor([{ status: 'busy' }], 1));

    expect(mockState.started.length).toBe(0);
    expect(mockState.ended.length).toBe(0);
    const updated = mockState.updated.at(-1) as GlanceableLiveActivityContentState | undefined;
    expect(updated?.status).toBe('happy');
    expect(updated?.running).toBe(1);
    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });

  it('gives adopted empty work the native terminal window without a publisher timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockState.instances = [
      {
        getPushToken: vi.fn().mockResolvedValue(null),
        update: (next: unknown) => mockState.updated.push(next),
        end: (policy: unknown, props?: unknown, contentDate?: unknown) =>
          mockState.ended.push({ policy, props, contentDate }),
      },
    ];

    iosSink.publish(snapshotFor([], 1));
    await iosSink.waitForNativeTerminal?.();

    expect(mockState.ended).toMatchObject([
      {
        policy: { after: new Date(NOW + 8000) },
        props: { status: 'empty', running: 0, needsInput: 0, idle: 0 },
        contentDate: new Date(NOW),
      },
    ]);
    expect(mockState.updated.length).toBe(0);
    expect(subscriptions.has('activity')).toBe(false);
  });
});

describe('iosSink Approve gate', () => {
  const recordedAsk = (overrides: Partial<WaitingAsk> = {}): WaitingAsk => ({
    kiloSessionId: 'session-1',
    status: 'permission',
    isCloudAgent: true,
    scopeKey: 'scope',
    organizationId: null,
    userId: 'u1',
    recordedAt: NOW,
    statusUpdatedAt: null,
    boundPermissionId: 'perm_1',
    ...overrides,
  });

  it('carries canApprove only while a cloud-agent permission ask waits', () => {
    recordWaitingAsk(recordedAsk());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);
    expect(mockState.started.at(-1)?.props).toMatchObject({
      canApprove: true,
      approveSessionId: 'session-1',
      approvePermissionId: 'perm_1',
    });

    // A question ask resolves to `none`, so the layout must not offer Approve.
    recordWaitingAsk(recordedAsk({ status: 'question' }));
    iosSink.startOrUpdate(snapshotFor([{ status: 'question' }], 1), CTX);
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: false });

    // A legacy wrapper session has no single approval either.
    recordWaitingAsk(recordedAsk({ isCloudAgent: false }));
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 2), CTX);
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: false });

    // An ask with no bound request has no request to answer.
    recordWaitingAsk(recordedAsk({ boundPermissionId: null }));
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 3), CTX);
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: false });

    recordWaitingAsk(null);
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 4), CTX);
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: false });
    expect(mockState.updated.at(-1)).not.toHaveProperty('approveSessionId');
    expect(mockState.updated.at(-1)).not.toHaveProperty('approvePermissionId');
  });

  it('binds the non-empty recorded ask ids onto the content state', () => {
    recordWaitingAsk(
      recordedAsk({
        kiloSessionId: 'ses:bound',
        boundPermissionId: 'perm:bound',
      })
    );
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);
    expect(mockState.started.at(-1)?.props).toMatchObject({
      canApprove: true,
      approveSessionId: 'ses:bound',
      approvePermissionId: 'perm:bound',
    });

    recordWaitingAsk(recordedAsk({ kiloSessionId: '' }));
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 1), CTX);
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: false });
    expect(mockState.updated.at(-1)).not.toHaveProperty('approveSessionId');
    expect(mockState.updated.at(-1)).not.toHaveProperty('approvePermissionId');

    recordWaitingAsk(recordedAsk({ boundPermissionId: '' }));
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 2), CTX);
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: false });
    expect(mockState.updated.at(-1)).not.toHaveProperty('approveSessionId');
    expect(mockState.updated.at(-1)).not.toHaveProperty('approvePermissionId');
  });

  it('carries the flag through a publish update', () => {
    recordWaitingAsk(recordedAsk());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);

    recordWaitingAsk(null);
    iosSink.publish(snapshotFor([{ status: 'permission' }], 1));
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: false });

    recordWaitingAsk(recordedAsk());
    iosSink.publish(snapshotFor([{ status: 'permission' }], 2));
    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: true });
  });
});

describe('iosSink approve-failed notice', () => {
  const recordedAsk = (overrides: Partial<WaitingAsk> = {}): WaitingAsk => ({
    kiloSessionId: 'session-1',
    status: 'permission',
    isCloudAgent: true,
    // The scope key the record is stored under, as `selectWaitingAsk` derives
    // it: the notice draws on the stored snapshot for this same scope.
    scopeKey: buildOpaqueScopeKey(CTX),
    organizationId: null,
    userId: 'u1',
    recordedAt: NOW,
    statusUpdatedAt: null,
    boundPermissionId: 'perm_1',
    ...overrides,
  });

  const stored = () => snapshotFor([{ status: 'permission' }], 1);

  it('draws the failure line on the stored snapshot when the press cannot reach the backend', async () => {
    // The press runs with the app closed, so the only snapshot it has is the
    // persisted one: the counts already on the card, plus the failure line.
    recordWaitingAsk(recordedAsk());
    _setLastGlanceableSnapshotForTests(stored());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);

    setGlanceableActionNotice("Couldn't approve. Tap Approve to try again.");
    await renderStoredSnapshotWithNotice();

    expect(mockState.updated.at(-1)).toMatchObject({
      needsInput: 1,
      canApprove: true,
      notice: "Couldn't approve. Tap Approve to try again.",
    });
  });

  it('updates only the Live Activity without republishing Home widget snapshots or timelines', async () => {
    recordWaitingAsk(recordedAsk());
    _setLastGlanceableSnapshotForTests(stored());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);
    const snapshotsBefore = mockState.snapshots.length;
    const timelineBefore = mockState.timeline;

    setGlanceableActionNotice('failed');
    await renderStoredSnapshotWithNotice({ skipRestore: true });

    expect(mockState.updated.at(-1)).toMatchObject({ notice: 'failed', canApprove: true });
    expect(mockState.snapshots).toHaveLength(snapshotsBefore);
    expect(mockState.timeline).toBe(timelineBefore);
  });

  it('renders nothing when no snapshot was ever published', async () => {
    recordWaitingAsk(recordedAsk());
    _setLastGlanceableSnapshotForTests(null);

    setGlanceableActionNotice('failed');
    await renderStoredSnapshotWithNotice();

    expect(mockState.started).toEqual([]);
    expect(mockState.updated).toEqual([]);
  });

  it('does not finish a background notice render before ActivityKit applies it', async () => {
    recordWaitingAsk(recordedAsk());
    _setLastGlanceableSnapshotForTests(stored());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);
    const update = Promise.withResolvers<undefined>();
    mockState.updatePromise = update.promise;
    setGlanceableActionNotice('failed');
    let finished = false;
    const render = (async () => {
      await renderStoredSnapshotWithNotice();
      finished = true;
    })();

    try {
      await vi.waitFor(() => {
        expect(mockState.updated).toHaveLength(1);
      });
      expect(finished).toBe(false);
      expect(mockState.started[0]?.props).not.toHaveProperty('notice');
    } finally {
      update.resolve(undefined);
      await render;
    }

    expect(finished).toBe(true);
    expect(mockState.started[0]?.props).toMatchObject({ notice: 'failed', canApprove: true });
  });

  it('drops the notice when a different ask is recorded', () => {
    recordWaitingAsk(recordedAsk());
    setGlanceableActionNotice('failed');
    recordWaitingAsk(recordedAsk({ kiloSessionId: 'session-2' }));

    iosSink.startOrUpdate(stored(), CTX);

    // A failure line must never describe the ask that replaced it.
    expect(mockState.started.at(-1)?.props).not.toHaveProperty('notice');
  });

  it('reports a rejected native notice update to the interaction error handler', async () => {
    recordWaitingAsk(recordedAsk());
    _setLastGlanceableSnapshotForTests(stored());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);
    const update = Promise.withResolvers<undefined>();
    mockState.updatePromise = update.promise;
    setGlanceableActionNotice('failed');
    const render = renderStoredSnapshotWithNotice();

    await vi.waitFor(() => {
      expect(mockState.updated).toHaveLength(1);
    });
    const rejected = expect(render).rejects.toThrow('native notice update failed');
    update.reject(new Error('native notice update failed'));
    await rejected;

    mockState.updatePromise = null;
    await renderStoredSnapshotWithNotice();
    expect(mockState.started[0]?.props).toMatchObject({ notice: 'failed', canApprove: true });
  });

  it('does not start a replacement card when the notice has no native activity to update', async () => {
    recordWaitingAsk(recordedAsk());
    _setLastGlanceableSnapshotForTests(stored());
    setGlanceableActionNotice('failed');

    await renderStoredSnapshotWithNotice();

    expect(mockState.started).toEqual([]);
    expect(mockState.updated).toEqual([]);
  });

  it('drops the notice once no work needs input', () => {
    recordWaitingAsk(recordedAsk());
    setGlanceableActionNotice('failed');
    iosSink.publish(snapshotFor([], 1));

    iosSink.startOrUpdate(stored(), CTX);

    expect(mockState.started.at(-1)?.props).not.toHaveProperty('notice');
  });

  it('clears the previous failure notice when a retry starts approving', () => {
    recordWaitingAsk(recordedAsk());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);
    setGlanceableActionNotice('failed');

    setGlanceableActionApproving(true);
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 1), CTX);

    const props = mockState.updated.at(-1);
    expect(props).toMatchObject({ approving: true });
    expect(props).not.toHaveProperty('notice');
  });

  it('clears the in-flight approving mark once no work needs input', () => {
    recordWaitingAsk(recordedAsk());
    setGlanceableActionApproving(true);
    iosSink.publish(snapshotFor([], 1));

    iosSink.startOrUpdate(stored(), CTX);

    expect(mockState.started.at(-1)?.props).not.toHaveProperty('approving');
  });

  it('keeps the notice when an older revision is discarded unrendered', () => {
    recordWaitingAsk(recordedAsk());
    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 0), CTX);
    setGlanceableActionNotice('failed');

    // The revision guard drops this snapshot without rendering it: it must not
    // prune the line the card on screen is still carrying (its zero needs-input
    // count would clear the notice).
    const stale = {
      ...snapshotFor([{ status: 'busy' }], 0),
      updatedAt: new Date(NOW - 60_000).toISOString(),
    };
    iosSink.startOrUpdate(stale, CTX);
    expect(mockState.updated).toEqual([]);

    iosSink.startOrUpdate(snapshotFor([{ status: 'permission' }], 1), CTX);

    expect(mockState.updated.at(-1)).toMatchObject({ canApprove: true, notice: 'failed' });
  });
});

describe('iosSink idle updates', () => {
  it('keeps the same card when every agent goes idle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([{ status: 'idle' }], 1));
    await vi.advanceTimersByTimeAsync(0);

    expect(mockState.started).toHaveLength(1);
    expect(mockState.started[0]).toMatchObject({
      ended: false,
      props: { status: 'happy', running: 0, idle: 1 },
    });
    expect(mockState.ended).toEqual([]);
  });

  it('updates the same card when work resumes after idle', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    iosSink.publish(snapshotFor([{ status: 'idle' }], 1));
    const resumed = snapshotFor([{ status: 'busy' }], 2);
    iosSink.publish(resumed);
    iosSink.startOrUpdate(resumed, CTX);

    expect(mockState.started).toHaveLength(1);
    expect(mockState.started[0]).toMatchObject({ ended: false, props: { running: 1, idle: 0 } });
    expect(mockState.ended).toEqual([]);
  });
});

describe('clearActivityKitDeniedIfAvailable', () => {
  it('returns false when the surface was never denied', () => {
    expect(clearActivityKitDeniedIfAvailable()).toBe(false);
    expect(getActivityKitDenied()).toBe(false);
  });

  it('clears the denied latch without probing native instances', () => {
    mockState.startError = {
      code: 'ERR_LIVE_ACTIVITIES_NOT_SUPPORTED',
      message: 'Live Activities are not supported on this device',
    };
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    expect(getActivityKitDenied()).toBe(true);

    mockState.startError = null;
    mockState.instancesError = {
      code: 'ERR_LIVE_ACTIVITIES_NOT_SUPPORTED',
      message: 'a native instance probe must not decide recovery',
    };
    expect(clearActivityKitDeniedIfAvailable()).toBe(true);
    expect(getActivityKitDenied()).toBe(false);
  });

  it('skips starts and keeps the latch while the system switch disallows Live Activities', () => {
    mockState.systemAllows = false;
    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);

    expect(mockState.started).toHaveLength(0);
    expect(getActivityKitDenied()).toBe(true);
    expect(clearActivityKitDeniedIfAvailable()).toBe(false);
    expect(getActivityKitDenied()).toBe(true);

    mockState.systemAllows = true;
    expect(clearActivityKitDeniedIfAvailable()).toBe(true);
    expect(getActivityKitDenied()).toBe(false);

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);
    expect(mockState.started).toHaveLength(1);
  });
});

describe('buildGlanceableViewProps', () => {
  afterEach(() => {
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
  });

  it('ranks the compact primary count as needs-input, then running, then idle', () => {
    const props = buildGlanceableViewProps(
      snapshotFor(
        [{ status: 'busy' }, { status: 'busy' }, { status: 'idle' }, { status: 'question' }],
        0
      ),
      {},
      key => key
    );
    expect(props.primaryLabel).toBe('glanceable.needsInput');
    expect(props.primaryCount).toBe(1);
    expect(props.countLines.map(line => line.label)).toEqual([
      'glanceable.needsInput',
      'common.working',
      'common.scheduled',
      'common.idle',
    ]);
  });

  it('carries no organization name or raw id into the widget JSON', () => {
    // A waiting row with its own status timestamp, so the assertion below
    // covers the one field that carries a time into the widget payload.
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'question', statusUpdatedAt: new Date(NOW - 60_000).toISOString() }],
      userId: 'user-9f3a-leak',
      organizationId: 'org-acme-7-leak',
      now: NOW,
    });

    const props = buildGlanceableViewProps(snapshot, {}, key => key);
    const json = JSON.stringify(props);

    expect(json).not.toContain('user-9f3a-leak');
    expect(json).not.toContain('org-acme-7-leak');
    expect(json).not.toContain(snapshot.scopeKey);
    expect(props.home?.checkedAt).toBe(snapshot.updatedAt);
    expect(json).not.toContain('revision');
    // The newest session's title is the one exception the owner granted, and
    // it never rides in the snapshot: without the surface extra there is no
    // title payload at all.
    expect(props.newestTitle).toBeNull();
  });

  it('carries the oldest wait through the stale status', () => {
    const waited = new Date(NOW - 600_000).toISOString();
    const stale = snapshotFor([{ status: 'question', statusUpdatedAt: waited }], 1, 'stale');

    // Stale means updates stopped, not that the wait ended, so the Live
    // Activity keeps reporting how long the agent has been blocked. Only that
    // surface carries the wait — no widget family is wide enough for it.
    expect(buildGlanceableLiveActivityContentState(stale).needsInputSince).toBe(waited);
  });

  it('reports no wait unless a row needs input', () => {
    const working = snapshotFor(
      [{ status: 'busy', statusUpdatedAt: new Date(NOW - 600_000).toISOString() }],
      1
    );
    expect(buildGlanceableLiveActivityContentState(working).needsInputSince).toBeNull();

    const empty = snapshotFor([], 1);
    expect(buildGlanceableLiveActivityContentState(empty).needsInputSince).toBeNull();
  });

  it('carries a notice only when a caller sets one', () => {
    const waiting = snapshotFor([{ status: 'permission' }], 0);

    // A server-written state and a card with nothing to say omit the field, so
    // the layout draws no line rather than an empty one.
    expect(buildGlanceableLiveActivityContentState(waiting).notice).toBeUndefined();

    expect(buildGlanceableLiveActivityContentState(waiting, true, 'Could not approve').notice).toBe(
      'Could not approve'
    );
  });

  it('speaks the status word, numeric counts, then Open agents', () => {
    // The keys stand in for translated copy, and the catalog joins a list with
    // a comma, so this translator answers the joiner and echoes every other key.
    const echo = (key: string): string => (key === 'common.listJoiner' ? ', ' : key);
    const stale = buildGlanceableViewProps(
      snapshotFor([{ status: 'busy' }, { status: 'busy' }, { status: 'question' }], 1, 'stale'),
      {},
      echo
    );
    expect(stale.accessibilityLabel).toBe(
      'glanceable.stale, 1 glanceable.needsInput, 2 common.working, glanceable.openAgents'
    );

    const happy = buildGlanceableViewProps(snapshotFor([{ status: 'busy' }], 0), {}, echo);
    expect(happy.accessibilityLabel).toBe('1 common.working, glanceable.openAgents');

    const empty = buildGlanceableSnapshot({
      ...CTX,
      sessions: [],
      now: NOW,
      previousRevision: 1,
    });
    expect(buildGlanceableViewProps(empty, {}, echo).accessibilityLabel).toBe(
      'glanceable.noneWaiting, glanceable.openAgents'
    );
  });

  it('offers Approve and New agent for a permission wait', () => {
    const snapshot = snapshotFor([{ status: 'permission' }], 0);
    const props = buildGlanceableViewProps(snapshot, {}, key => key, {
      snapshot,
      details: { ...emptyHomeWidgetDetails(), approvalKey: 'a'.repeat(64) },
    });
    expect(props.actions).toEqual({ approve: true, newAgent: true });
    expect(props.statusLine).toBeNull();
  });

  it.each(['question', 'retry'] as const)(
    'offers no Approve for a %s wait the action cannot answer',
    status => {
      const props = buildGlanceableViewProps(snapshotFor([{ status }], 0), {}, key => key);
      expect(props.actions).toEqual({ approve: false, newAgent: true });
    }
  );

  it('keeps New agent available while another agent works', () => {
    const props = buildGlanceableViewProps(snapshotFor([{ status: 'busy' }], 0), {}, key => key);
    expect(props.actions).toEqual({ approve: false, newAgent: true });
  });

  it('offers New agent and none of the others for the empty state', () => {
    const props = buildGlanceableViewProps(snapshotFor([], 1), {}, key => key);
    expect(props.actions).toEqual({ approve: false, newAgent: true });
    expect(props.statusLine).toBe('glanceable.noneWaiting');
  });

  it.each(['waiting', 'signed_out', 'privacy'] as const)(
    'offers no action and no title for a locked %s surface',
    status => {
      const props = buildGlanceableViewProps(snapshotFor([], 1, status), {}, key => key);
      expect(props.actions).toEqual({ approve: false, newAgent: false });
      expect(props.newestTitle).toBeNull();
      expect(toWidgetProps(props).actions).toEqual({ approve: false, newAgent: false });
    }
  );

  it('keeps Approve available and names the failure in the reserved slot', () => {
    setSurfaceExtras({
      newestSessionTitle: 'Fix the flaky test',
      actionFeedback: 'couldNotApprove',
    });
    const snapshot = snapshotFor([{ status: 'permission' }], 0);
    const props = buildGlanceableViewProps(snapshot, {}, key => key, {
      snapshot,
      details: { ...emptyHomeWidgetDetails(), approvalKey: 'a'.repeat(64) },
    });
    expect(props.newestTitle).toBe('glanceable.couldNotApprove');
    expect(props.actions).toEqual({ approve: true, newAgent: true });
  });

  it('holds the in-flight action in the reserved slot', () => {
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: 'approving' });
    const props = buildGlanceableViewProps(
      snapshotFor([{ status: 'question' }], 0),
      {},
      key => key
    );
    expect(props.newestTitle).toBe('glanceable.approving');
  });

  it('composes the newest-session line and drops a null one on the widget write', () => {
    setSurfaceExtras({ newestSessionTitle: 'Fix the flaky test', actionFeedback: null });
    const props = buildGlanceableViewProps(snapshotFor([{ status: 'busy' }], 0), {}, translateCopy);
    expect(props.newestTitle).toBe('Newest: Fix the flaky test');
    expect(toWidgetProps(props)).toMatchObject({ newestTitle: 'Newest: Fix the flaky test' });

    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
    const untitled = buildGlanceableViewProps(
      snapshotFor([{ status: 'busy' }], 0),
      {},
      translateCopy
    );
    expect(untitled.newestTitle).toBeNull();
    expect('newestTitle' in toWidgetProps(untitled)).toBe(false);
  });

  it('inserts a title containing replacement patterns literally', () => {
    setSurfaceExtras({ newestSessionTitle: 'A $& and $` title', actionFeedback: null });
    const props = buildGlanceableViewProps(snapshotFor([{ status: 'busy' }], 0), {}, translateCopy);

    expect(props.newestTitle).toBe('Newest: A $& and $` title');
  });

  it('keeps the title on the stale frame and off the expired and terminal frames', () => {
    setSurfaceExtras({ newestSessionTitle: 'Fix the flaky test', actionFeedback: null });
    const happy = snapshotFor([{ status: 'busy' }], 0);
    // Stale still draws rows, so the reserved slot keeps its line; the expired
    // and terminal frames assert no work at all, title included.
    expect(staleTimelineFrame(happy, translateCopy)[0]?.props.newestTitle).toBe(
      'Newest: Fix the flaky test'
    );
    const expired = buildGlanceableViewProps(
      snapshotFor([{ status: 'busy' }], 0, 'expired'),
      {},
      translateCopy
    );
    expect(expired.newestTitle).toBeNull();
    expect('newestTitle' in toWidgetProps(expired)).toBe(false);
  });

  it('carries the newest-result fact and the label of its count row', () => {
    const newestAt = new Date(NOW - 120_000).toISOString();
    const props = buildGlanceableViewProps(
      snapshotFor([
        { status: 'busy', statusUpdatedAt: new Date(NOW - 600_000).toISOString() },
        { status: 'question', statusUpdatedAt: newestAt },
      ]),
      {},
      key => key
    );

    expect(props.newestResultKind).toBe('needsInput');
    expect(props.newestResultAt).toBe(newestAt);
    // The label is the mapped row's own, not a second translation of the word.
    expect(props.newestResultLabel).toBe('glanceable.needsInput');
    expect(props.newestResultLabel).toBe(
      props.countLines.find(line => line.kind === 'needsInput')?.label
    );
  });

  it('keeps the newest-result fact on the stale frame beside the counts', () => {
    const newestAt = new Date(NOW - 120_000).toISOString();
    const props = buildGlanceableViewProps(
      snapshotFor([{ status: 'question', statusUpdatedAt: newestAt }], 1, 'stale'),
      {},
      key => key
    );

    expect(props.countLines).toHaveLength(4);
    expect(props.statusLine).toBe('glanceable.stale');
    // The layout's footer prefers `statusLine`, but the props still carry the
    // fact so a later fresh publish needs no second build.
    expect(props.newestResultKind).toBe('needsInput');
    expect(props.newestResultAt).toBe(newestAt);
  });

  it('reports no newest result while counts show but no row has a timestamp', () => {
    const props = buildGlanceableViewProps(snapshotFor([{ status: 'busy' }], 0), {}, key => key);
    expect(props.countLines).toHaveLength(4);
    expect(props.newestResultKind).toBeNull();
    expect(props.newestResultLabel).toBeNull();
    expect(props.newestResultAt).toBeNull();
  });

  it('reports no newest result on any locked or waiting frame', () => {
    for (const locked of [
      snapshotFor([], 0),
      snapshotFor([], 0, 'waiting'),
      snapshotFor([], 0, 'expired'),
      snapshotFor([], 0, 'signed_out'),
      snapshotFor([], 0, 'privacy'),
    ]) {
      const props = buildGlanceableViewProps(locked, {}, key => key);
      expect(props.newestResultKind).toBeNull();
      expect(props.newestResultLabel).toBeNull();
      expect(props.newestResultAt).toBeNull();
    }
  });
});

const COPY: Record<string, string> = {
  'glanceable.newestSession': 'Newest: {{title}}',
};

function translateCopy(key: string): string {
  return COPY[key] ?? key;
}

describe('toWidgetProps', () => {
  it('omits every null field so the UserDefaults write cannot throw', () => {
    const props = toWidgetProps(buildGlanceableViewProps(snapshotFor([], 1), {}, key => key));

    expect(Object.values(props)).not.toContain(null);
    expect('primaryLabel' in props).toBe(false);
    expect('primaryKind' in props).toBe(false);
    expect('needsInputSince' in props).toBe(false);
    expect('scheduledAt' in props).toBe(false);
    expect('newestResultKind' in props).toBe(false);
    expect('newestResultLabel' in props).toBe(false);
    expect('newestResultAt' in props).toBe(false);
    expect('newestTitle' in props).toBe(false);
    expect(props.statusLine).toBe('glanceable.noneWaiting');
  });

  it('keeps the newest-result fields the large card draws', () => {
    const newestAt = new Date(NOW - 60_000).toISOString();
    const props = toWidgetProps(
      buildGlanceableViewProps(
        snapshotFor([{ status: 'question', statusUpdatedAt: newestAt }], 0),
        {},
        key => key
      )
    );

    expect(props).toMatchObject({
      newestResultKind: 'needsInput',
      newestResultLabel: 'glanceable.needsInput',
      newestResultAt: newestAt,
    });
  });

  it('keeps every non-null field', () => {
    const source = buildGlanceableViewProps(
      snapshotFor([{ status: 'question' }], 0),
      {},
      key => key
    );

    expect(toWidgetProps(source)).toMatchObject({
      primaryLabel: 'glanceable.needsInput',
      primaryKind: 'needsInput',
      primaryCount: 1,
      countLines: [
        { kind: 'needsInput', count: 1 },
        { kind: 'running', count: 0 },
        { kind: 'scheduled', count: 0 },
        { kind: 'idle', count: 0 },
      ],
    });
  });
});

describe('iosSink stray sweep', () => {
  /** A card this process never started, as native discovery reports it. */
  function nativeStray(getPushToken: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(null)): {
    end: ReturnType<typeof vi.fn>;
    getPushToken: ReturnType<typeof vi.fn>;
    updated: unknown[];
  } {
    const end = vi.fn();
    const updated: unknown[] = [];
    mockState.instances.push({
      getPushToken,
      update: (next: unknown) => updated.push(next),
      end,
    });
    return { end, getPushToken, updated };
  }

  /** A persisted snapshot stamped now, so its claim has not expired. */
  function freshSnapshot(
    sessions: { status: string }[] = [{ status: 'busy' }],
    status?: GlanceableSnapshotStatusOverride
  ): GlanceableAgentsSnapshot {
    return buildGlanceableSnapshot({
      sessions,
      userId: 'u1',
      organizationId: null,
      now: Date.now(),
      ...(status === undefined ? {} : { status }),
    });
  }

  it('keeps one card and ends the rest on launch while the persisted work claims one', async () => {
    const cards = [nativeStray(), nativeStray(), nativeStray()];
    _setLastGlanceableSnapshotForTests(freshSnapshot());

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(2);
    });
    // The single survivor is adopted, never replaced by a second start.
    expect(mockState.started).toHaveLength(0);
  });

  it('ends strays without waiting on a push-token lookup', async () => {
    const neverSettling = vi.fn(() => new Promise<string | null>(() => undefined));
    const cards = [nativeStray(neverSettling), nativeStray(neverSettling)];
    _setLastGlanceableSnapshotForTests(freshSnapshot());

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(1);
    });
    const ended = cards.find(card => card.end.mock.calls.length > 0);
    expect(ended?.getPushToken).not.toHaveBeenCalled();
  });

  it('keeps one card for an empty unexpired snapshot, for a push-to-start it has not adopted', async () => {
    const cards = [nativeStray(), nativeStray()];
    _setLastGlanceableSnapshotForTests(freshSnapshot([]));

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(1);
    });
    expect(mockState.started).toHaveLength(0);
  });

  it('ends every card on launch when the persisted claim has expired', async () => {
    const cards = [nativeStray(), nativeStray(), nativeStray()];
    _setLastGlanceableSnapshotForTests({
      ...freshSnapshot(),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(3);
    });
  });

  it('ends every card for an expired snapshot whose expiry was renewed', async () => {
    const cards = [nativeStray(), nativeStray()];
    // `applyExpiry` stamps the lapsed snapshot eight hours out, so the timestamp
    // alone reads as unexpired; the status is what says nothing owns a card.
    _setLastGlanceableSnapshotForTests(freshSnapshot([], 'expired'));

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(2);
    });
  });

  it('ends every card on launch when no snapshot claims one', async () => {
    const cards = [nativeStray(), nativeStray()];
    _setLastGlanceableSnapshotForTests(null);

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(2);
    });
  });

  it('keeps one card when the persisted owner could not be read', async () => {
    const cards = [nativeStray(), nativeStray()];
    // A locked keychain at launch: the record may name an owner, so the card a
    // push-to-start just raised must not be swept away as if none existed.
    _setLastGlanceableSnapshotForTests(null);
    _setGlanceableRestoreUnavailableForTests(true);

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(1);
    });
    expect(mockState.started).toHaveLength(0);
  });

  it('keeps one card while the persisted owner is still being restored', async () => {
    const cards = [nativeStray(), nativeStray()];
    // Launch: the AppState listener can reach the sweep before the SecureStore
    // read lands, so a null in-memory snapshot means "not read yet", not
    // "nothing persisted". The cards the mirror may still name must survive.
    const gate = Promise.withResolvers<null>();
    _setSecureStoreForTests({
      setItemAsync: secureStoreMock.setItemAsync,
      getItemAsync: async () => {
        await gate.promise;
        return null;
      },
    });

    const restore = restorePersistedGlanceable();
    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(1);
    });
    expect(mockState.started).toHaveLength(0);

    gate.resolve(null);
    await restore;
  });

  it('sweeps again once the deferred restore lands, so an unowned card cannot survive it', async () => {
    const cards = [nativeStray(), nativeStray()];
    // Launch: the foreground edge reaches the sweep before the SecureStore read
    // lands, so the sweep defers with the duplicates collapsed. That read is
    // the only thing that will settle it, and it then reports an empty mirror,
    // so no snapshot owns the surface and the card the sweep kept is unowned.
    // The deferred sweep must run again instead of waiting for some later
    // foreground or publisher update.
    const gate = Promise.withResolvers<null>();
    _setSecureStoreForTests({
      setItemAsync: secureStoreMock.setItemAsync,
      getItemAsync: async (key: string) => {
        await gate.promise;
        // The probe answers, so the empty mirror is a real answer rather than an
        // unreadable keychain.
        return key === WIDGET_STORE_CLASS_MARKER.key ? WIDGET_STORE_CLASS_MARKER.value : null;
      },
    });

    const restore = restorePersistedGlanceable();
    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(1);
    });

    gate.resolve(null);
    await restore;

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(2);
    });
  });

  it('keeps one card while a later restore is in flight, not only the first', async () => {
    const cards = [nativeStray(), nativeStray()];
    // The first restore settles against an empty mirror, so the in-memory
    // snapshot stays null and a caller would read it as "nothing persisted".
    await restorePersistedGlanceable();

    // A later restore re-opens the read window. A sweep landing in it must not
    // read the still-null snapshot as "nothing persisted": the record this read
    // is about to consult may name an owner.
    const gate = Promise.withResolvers<null>();
    _setSecureStoreForTests({
      setItemAsync: secureStoreMock.setItemAsync,
      getItemAsync: async () => {
        await gate.promise;
        return null;
      },
    });
    const restore = restorePersistedGlanceable();
    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(1);
    });
    expect(mockState.started).toHaveLength(0);

    gate.resolve(null);
    await restore;
  });

  it.each(['signed_out', 'privacy'] as const)(
    'ends every card on launch after a %s blank',
    async status => {
      const cards = [nativeStray(), nativeStray()];
      _setLastGlanceableSnapshotForTests({ ...freshSnapshot(), status });

      sweepStrayActivities();

      await vi.waitFor(() => {
        expect(endedCount(cards)).toBe(2);
      });
    }
  );

  it('ends every card on foreground while the in-app switch is off', async () => {
    const cards = [nativeStray(), nativeStray()];
    _setLastGlanceableSnapshotForTests(freshSnapshot());
    setLiveActivityEnabledValue(false);

    sweepStrayActivities();

    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(2);
    });
  });

  it('leaves every card alone on foreground while the system switch disallows Live Activities', () => {
    const cards = [nativeStray(), nativeStray()];
    _setLastGlanceableSnapshotForTests(null);
    mockState.systemAllows = false;

    sweepStrayActivities();

    expect(endedCount(cards)).toBe(0);
    expect(mockState.started).toHaveLength(0);
    expect(getActivityKitDenied()).toBe(true);
  });

  it('gives the surviving card the current counts instead of starting a second one', async () => {
    const cards = [nativeStray(), nativeStray()];
    _setLastGlanceableSnapshotForTests(freshSnapshot());

    sweepStrayActivities();

    // The sweep is what collapses the duplicates before the publish: without it
    // both stale cards would still hold the surface when the counts arrive.
    await vi.waitFor(() => {
      expect(endedCount(cards)).toBe(1);
    });
    const survivors = cards.filter(card => card.end.mock.calls.length === 0);
    expect(survivors).toHaveLength(1);
    const card = survivors[0];

    iosSink.startOrUpdate(snapshotFor([{ status: 'busy' }, { status: 'busy' }], 1), CTX);

    expect(mockState.started).toHaveLength(0);
    expect(card?.updated).toHaveLength(1);
    expect(card?.updated[0]).toMatchObject({ running: 2 });
  });
});
