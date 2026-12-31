/* eslint-disable max-lines -- one cohesive sink suite sharing the native + widget mock harness */
import {
  buildGlanceableSnapshot,
  type GlanceableAgentsSnapshot,
  type GlanceableSnapshotStatusOverride,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GlanceablePublisher } from '@/lib/glanceable/publisher';
import { _resetHomeWidgetDataForTests } from '@/lib/glanceable/home-widget-data';
import { setGlanceableDelivery } from '@/lib/glanceable/sink-registry';
import { setSurfaceExtras } from '@/lib/glanceable/surface-extras';
import {
  _resetWaitingAskForTests,
  recordWaitingAsk,
  type WaitingAsk,
} from '@/lib/glanceable/waiting-ask';
import { i18n } from '@/i18n';

import {
  _resetAndroidSinkForTests,
  androidSink,
  handleAppStateActive,
  refreshPostedCardAction,
  renderStoredSnapshotWithNotice,
  setGlanceableActionApproving,
  setGlanceableActionNotice,
} from './android-sink';
import { _setPermissionReaderForTests, type NotificationPermissionStatus } from './permission';
import { getCurrentWidgetProps } from './widget-render';
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
  getCalendars: () => [{ uses24hourClock: false }],
}));
vi.mock('@/lib/glanceable/delivery-registration', () => ({}));

const mocks = vi.hoisted(() => {
  type Card = {
    title: string;
    text: string;
    textIsError: boolean;
    subText: string | null;
    compactText: string | null;
    openLabel: string;
    openUrl: string;
    approveLabel: string | null;
    approveSessionId: string | null;
    approvePermissionId: string | null;
    newAgentLabel: string | null;
    newAgentUrl: string;
  };
  let notification:
    | (Card & {
        channelId: string;
        alerting: boolean;
        promotion: boolean;
        needsInput: boolean | null;
      })
    | null = null;

  // Capture the requested bridge timeout, not Android's alarm cancellation behavior.
  let notificationDeadline: number | null = null;
  let widgetSnapshot: string | null = null;
  let widgetDeadline = 0;
  // The native module mirrors the channel its posted card carries and removes
  // the mirror on dismiss; the sink reads it to adopt the kind after a restart.
  let postedChannel: string | null = null;

  // eslint-disable-next-line max-params -- the fake models the native bridge arguments
  function post(
    card: Card,
    channelId: string,
    alerting: boolean,
    promotion: boolean,
    needsInput: boolean | null,
    timeoutMs = 0
  ): void {
    notification = { ...card, channelId, alerting, promotion, needsInput };
    notificationDeadline = timeoutMs > 0 ? Date.now() + timeoutMs : null;
    postedChannel = channelId;
  }

  const isPromotionCapable = vi.fn(() => true);

  // The native `update` carries the terminal timeout and applies the promotion
  // gate from the capability check it re-runs instead of a JS flag.
  // eslint-disable-next-line max-params -- the fake models the native update bridge arguments
  function postUpdate(
    card: Card,
    channelId: string,
    alerting: boolean,
    timeoutMs = 0,
    needsInput: boolean | null = null
  ): void {
    post(card, channelId, alerting, isPromotionCapable(), needsInput, timeoutMs);
  }

  return {
    native: {
      isPromotionCapable,
      start: vi.fn(post),
      startWithNeedsInput: vi.fn(post),
      update: vi.fn(postUpdate),
      updateWithNeedsInput: vi.fn(postUpdate),
      end: vi.fn(() => {
        notification = null;
        notificationDeadline = null;
        postedChannel = null;
      }),
      setWidgetSnapshot: vi.fn((snapshot: string, deadline: number) => {
        widgetSnapshot = snapshot;
        widgetDeadline = deadline;
      }),
      setWidgetSnapshotWithRedraw: vi.fn(
        (snapshot: string, deadline: number, _redrawTimes: string) => {
          widgetSnapshot = snapshot;
          widgetDeadline = deadline;
        }
      ),
      getWidgetSnapshot: vi.fn(() => widgetSnapshot),
      getPostedChannel: () => postedChannel,
    },
    // Test control for the durable native marker a previous process left behind.
    setPostedChannel: (channelId: string | null) => {
      postedChannel = channelId;
    },
    // The sink owns only the ensure call; channel creation lives in @/lib/notifications.
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    ensureAndroidNotificationChannels: vi.fn(() => Promise.resolve(true)),
    getNotification: () => notification,
    getRequestedNotificationDeadline: () => notificationDeadline,
    getWidgetDeadline: () => widgetDeadline,
    requestWidgetUpdate: vi.fn(),
    alert: vi.fn(),
  };
});

vi.mock('expo', () => ({
  requireOptionalNativeModule: () => mocks.native,
}));

// The sink resolves `@/lib/notifications` lazily so the widget headless entry
// and the pure suites never load the native notifications graph; this mock is
// what the sink's dynamic import resolves to here.
vi.mock('@/lib/notifications', () => ({
  ensureAndroidNotificationChannels: mocks.ensureAndroidNotificationChannels,
}));

// Stub react-native so a foreground without permission can prove it raises no
// alert, and the pure node test graph never parses react-native's Flow sources.
vi.mock('react-native', () => ({
  Alert: { alert: (...args: unknown[]) => mocks.alert(...args) },
  Linking: { openSettings: (): void => undefined },
}));

// The sink imports the widget layout, whose primitives are unreachable under
// vitest; stub them so only the sink logic runs.
vi.mock('react-native-android-widget', () => ({
  FlexWidget: () => null,
  OverlapWidget: () => null,
  TextWidget: () => null,
  ImageWidget: () => null,
  requestWidgetUpdate: (...args: unknown[]) => mocks.requestWidgetUpdate(...args),
}));

const NOW = 1_750_000_000_000;
const CTX = { organizationId: null, userId: 'u1' };

const subscriptions = new Set<string>();
const delivery = {
  registerScopeTokens: vi.fn(() => subscriptions.add('scope')),
  registerTokens: vi.fn(() => subscriptions.add('scope')),
  cleanupTokens: vi.fn((lifetime: 'scope' | 'activity') => {
    if (lifetime === 'scope') {
      subscriptions.clear();
    }
  }),
  unregisterTokens: vi.fn().mockImplementation(async () => {
    await Promise.resolve();
    subscriptions.clear();
    return { ok: true, tokens: [] };
  }),
};

function snapshotFor(
  sessions: { status: string }[],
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

const MIXED = {
  ...snapshotFor([{ status: 'busy' }], 0),
  needsInput: 2,
  idle: 3,
  running: 4,
};

/** The two notification actions when no ask is recorded. */
function noAskActions(): {
  openLabel: string;
  openUrl: string;
  approveLabel: string | null;
} {
  return {
    openLabel: i18n.t('glanceable.openSession'),
    openUrl: 'kiloapp:///cloud/sessions',
    approveLabel: null,
  };
}

/** A recorded waiting ask; overrides carry the case under test. */
function waitingAsk(overrides: Partial<WaitingAsk> = {}): WaitingAsk {
  return {
    kiloSessionId: 'ses_waiting',
    status: 'permission',
    isCloudAgent: true,
    scopeKey: 'scope-u1',
    organizationId: null,
    userId: 'u1',
    recordedAt: NOW,
    statusUpdatedAt: null,
    boundPermissionId: 'perm_1',
    ...overrides,
  };
}

async function flushAsync(): Promise<void> {
  // The channel ensurer resolves `@/lib/notifications` through a dynamic
  // import, so a start settles over more turns than a direct call: advance the
  // timer queue the import promise rides on, then drain the microtasks.
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** A permission reader whose resolution the test controls by hand. */
function deferredPermission(): {
  promise: Promise<NotificationPermissionStatus>;
  resolve: (status: NotificationPermissionStatus) => void;
} {
  let storedResolve: ((status: NotificationPermissionStatus) => void) | undefined = undefined;
  const promise = new Promise<NotificationPermissionStatus>(resolve => {
    storedResolve = resolve;
  });
  return {
    promise,
    resolve: status => {
      storedResolve?.(status);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.native.setWidgetSnapshot('', 0);
  _resetAndroidSinkForTests();
  _resetHomeWidgetDataForTests();
  _resetWaitingAskForTests();
  // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
  _setPermissionReaderForTests(() => Promise.resolve('granted'));
  setGlanceableDelivery(delivery);
  subscriptions.clear();
  delivery.registerScopeTokens.mockClear();
  delivery.registerTokens.mockClear();
  delivery.cleanupTokens.mockClear();
  delivery.unregisterTokens.mockClear();
  mocks.native.isPromotionCapable.mockReturnValue(true);
  mocks.native.end();
  mocks.native.startWithNeedsInput.mockClear();
  mocks.native.updateWithNeedsInput.mockClear();
  mocks.native.end.mockClear();
  mocks.ensureAndroidNotificationChannels.mockClear();
  mocks.requestWidgetUpdate.mockClear();
  mocks.alert.mockClear();
});

afterEach(() => {
  _setPermissionReaderForTests(null);
  vi.useRealTimers();
});

describe('androidSink start and update', () => {
  it('keeps scope delivery available before and after work arrives in the background', async () => {
    const publisher = new GlanceablePublisher({ sinks: [androidSink], now: () => NOW });
    publisher.handleSessions([], CTX);
    await flushAsync();
    expect(mocks.getNotification()).toBeNull();
    expect(getCurrentWidgetProps()?.statusLine).toBe('No agents waiting');
    expect(subscriptions).toEqual(new Set(['scope']));

    publisher.applySnapshot(snapshotFor([{ status: 'busy' }], 1), CTX);
    await flushAsync();
    expect(mocks.getNotification()).toMatchObject({ title: '1 Working', text: '' });

    publisher.handleSessions([], CTX);
    await vi.advanceTimersByTimeAsync(8000);
    expect(mocks.getNotification()).toBeNull();
    expect(subscriptions).toEqual(new Set(['scope']));
    publisher.dispose();
  });

  it('forwards the ranked compact number and all counts on start and update', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: '4 Working · 3 Idle',
      ...noAskActions(),
      compactText: '2',
      channelId: 'needs-input',
      alerting: true,
      promotion: true,
    });

    androidSink.startOrUpdate({ ...MIXED, revision: 2, needsInput: 0 }, CTX);
    await flushAsync();
    expect(mocks.getNotification()).toMatchObject({
      title: '4 Working',
      text: '3 Idle',
      ...noAskActions(),
      compactText: '4',
      channelId: 'agent-progress',
      alerting: false,
      promotion: true,
    });

    androidSink.startOrUpdate({ ...MIXED, revision: 3, needsInput: 0, idle: 0 }, CTX);
    await flushAsync();
    expect(mocks.getNotification()).toMatchObject({
      title: '4 Working',
      text: '',
      ...noAskActions(),
      compactText: '4',
      channelId: 'agent-progress',
      alerting: false,
      promotion: true,
    });
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledTimes(2);
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '2 Needs input',
        text: '4 Working · 3 Idle',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: '2',
      }),
      'needs-input',
      true,
      true,
      true
    );
    expect(mocks.native.updateWithNeedsInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: '4 Working',
        text: '',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: '4',
      }),
      'agent-progress',
      false,
      0,
      false
    );
  });

  it('carries needs-input on entry and does not re-alert on a later update in that kind', async () => {
    const needsInput = { ...MIXED, needsInput: 1 };
    androidSink.startOrUpdate(needsInput, CTX);
    await flushAsync();
    expect(mocks.getNotification()).toMatchObject({ channelId: 'needs-input', alerting: true });

    androidSink.startOrUpdate({ ...needsInput, revision: 2 }, CTX);
    await flushAsync();
    expect(mocks.native.updateWithNeedsInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: expect.any(String),
      }),
      'needs-input',
      false,
      0,
      true
    );
  });

  it('stays on the silent progress channel while no work needs input', async () => {
    androidSink.startOrUpdate({ ...MIXED, needsInput: 0 }, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({ channelId: 'agent-progress', alerting: false });
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: expect.any(String),
      }),
      'agent-progress',
      false,
      true,
      false
    );
  });

  it('never starts an ongoing card for idle-only work, while the widget keeps it', async () => {
    const idleOnly = snapshotFor([{ status: 'idle' }], 0);
    androidSink.publish(idleOnly);
    androidSink.startOrUpdate(idleOnly, CTX);
    await flushAsync();

    // No card: only work that is running or waiting on the user is worth an
    // ongoing notification, because the card has no opt-in the way a placed
    // widget does.
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.getNotification()).toBeNull();
    // The widget is the surface that keeps showing idle work.
    expect(getCurrentWidgetProps()?.countLines.find(line => line.kind === 'idle')?.count).toBe('1');
  });

  it('alerts again when a progress card re-enters the needs-input kind', async () => {
    androidSink.startOrUpdate({ ...MIXED, needsInput: 0 }, CTX);
    await flushAsync();
    androidSink.startOrUpdate({ ...MIXED, revision: 2, needsInput: 1 }, CTX);
    await flushAsync();

    expect(mocks.native.updateWithNeedsInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: expect.any(String),
      }),
      'needs-input',
      true,
      0,
      true
    );
  });

  it('does not re-alert a needs-input card a previous process left in the shade', async () => {
    const needsInput = { ...MIXED, needsInput: 1 };
    // The previous JS process posted this card; the native posted-channel
    // marker survives the restart and still describes the card in the shade.
    mocks.setPostedChannel('needs-input');
    mocks.native.setWidgetSnapshot(JSON.stringify(needsInput), Date.parse(needsInput.expiresAt));
    _resetAndroidSinkForTests();
    const next = { ...needsInput, revision: needsInput.revision + 1 };

    androidSink.publish(next);
    androidSink.startOrUpdate(next, CTX);
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: expect.any(String),
      }),
      'needs-input',
      false,
      true,
      true
    );
  });

  it('alerts a needs-input entry after a restart that left a progress card', async () => {
    const progress = { ...MIXED, needsInput: 0 };
    mocks.setPostedChannel('agent-progress');
    mocks.native.setWidgetSnapshot(JSON.stringify(progress), 0);
    _resetAndroidSinkForTests();
    const next = { ...MIXED, needsInput: 1, revision: progress.revision + 1 };

    androidSink.publish(next);
    androidSink.startOrUpdate(next, CTX);
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: expect.any(String),
      }),
      'needs-input',
      true,
      true,
      true
    );
  });

  it('alerts the first needs-input post after a restart that never posted', async () => {
    const needsInput = { ...MIXED, needsInput: 1 };
    // Permission was denied, so a widget snapshot was stored without a card:
    // the native marker is absent and must not be read as a posted card.
    mocks.native.setWidgetSnapshot(JSON.stringify(needsInput), Date.parse(needsInput.expiresAt));
    _resetAndroidSinkForTests();
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    const next = { ...needsInput, revision: needsInput.revision + 1 };

    androidSink.publish(next);
    androidSink.startOrUpdate(next, CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    await handleAppStateActive();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: expect.any(String),
      }),
      'needs-input',
      true,
      true,
      true
    );
  });

  it('alerts the first needs-input post after the previous card was dismissed', async () => {
    const needsInput = { ...MIXED, needsInput: 1 };
    // A previous process posted the card and stored its widget snapshot.
    mocks.setPostedChannel('needs-input');
    mocks.native.setWidgetSnapshot(JSON.stringify(needsInput), Date.parse(needsInput.expiresAt));
    // The card then ended: a native dismiss clears the posted marker.
    mocks.native.end();
    _resetAndroidSinkForTests();
    const next = { ...needsInput, revision: needsInput.revision + 1 };

    androidSink.publish(next);
    androidSink.startOrUpdate(next, CTX);
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: expect.any(String),
      }),
      'needs-input',
      true,
      true,
      true
    );
  });

  it('ensures the Android channels before the first native start', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.ensureAndroidNotificationChannels).toHaveBeenCalledTimes(1);
    expect(mocks.ensureAndroidNotificationChannels.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.native.startWithNeedsInput.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('waits for channel creation before concurrent starts can post', async () => {
    const channels = Promise.withResolvers<boolean>();
    mocks.ensureAndroidNotificationChannels
      .mockReturnValueOnce(channels.promise)
      .mockReturnValueOnce(channels.promise);
    androidSink.startOrUpdate(MIXED, CTX);
    androidSink.startOrUpdate({ ...MIXED, revision: 2, needsInput: 0 }, CTX);
    await flushAsync();

    expect(mocks.ensureAndroidNotificationChannels).toHaveBeenCalledTimes(2);
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).not.toHaveBeenCalled();

    channels.resolve(true);
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.getNotification()).toMatchObject({
      title: '4 Working',
      text: '3 Idle',
      channelId: 'agent-progress',
      alerting: false,
    });
  });

  it('does not post when the channel pass reported failure, and starts on the next foreground', async () => {
    mocks.ensureAndroidNotificationChannels.mockResolvedValue(false);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(delivery.registerTokens).not.toHaveBeenCalled();

    mocks.ensureAndroidNotificationChannels.mockResolvedValue(true);
    void handleAppStateActive();
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect a start that a teardown cleared while the channel pass was outstanding', async () => {
    const channels = Promise.withResolvers<boolean>();
    mocks.ensureAndroidNotificationChannels.mockReturnValueOnce(channels.promise);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.ensureAndroidNotificationChannels).toHaveBeenCalledTimes(1);

    // The scope ended while the channel pass was open.
    androidSink.publish(snapshotFor([], MIXED.revision + 1, 'privacy'));
    channels.resolve(false);
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(delivery.registerTokens).not.toHaveBeenCalled();

    // The cleared start stays cleared: a later foreground posts nothing.
    void handleAppStateActive();
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
  });

  it('keeps the full summary when the device cannot promote', async () => {
    mocks.native.isPromotionCapable.mockReturnValue(false);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: '4 Working · 3 Idle',
      ...noAskActions(),
      compactText: '2',
      channelId: 'needs-input',
      alerting: true,
      promotion: false,
    });
  });

  it('forwards compact text when concurrent permission checks start then update', async () => {
    const deferred = deferredPermission();
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => deferred.promise);
    androidSink.startOrUpdate(MIXED, CTX);
    androidSink.startOrUpdate({ ...MIXED, revision: 2, needsInput: 0 }, CTX);
    deferred.resolve('granted');
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      title: '4 Working',
      text: '3 Idle',
      ...noAskActions(),
      compactText: '4',
      channelId: 'agent-progress',
      alerting: false,
      promotion: true,
    });
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledTimes(1);
  });

  it('does not start ongoing when notification permission is denied', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).not.toHaveBeenCalled();
  });

  it('does not post after endImmediate during an in-flight permission check', async () => {
    const deferred = deferredPermission();
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => deferred.promise);

    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();
    androidSink.endImmediate();
    deferred.resolve('granted');
    await flushAsync();

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).not.toHaveBeenCalled();
  });

  it('starts once permission is later granted for eligible work', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
  });

  it('discards an older revision without overwriting the latest', async () => {
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 4), CTX);
    await flushAsync();
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 5), CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledTimes(1);

    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 4), CTX);
    await flushAsync();
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty', snapshotFor([], 0)],
    ['waiting', snapshotFor([], 0, 'waiting')],
    ['expired', snapshotFor([], 0, 'expired')],
    ['signed_out', snapshotFor([], 0, 'signed_out')],
    ['privacy', snapshotFor([], 0, 'privacy')],
  ] as const)('never starts for a %s snapshot without eligible work', async (_label, snapshot) => {
    androidSink.startOrUpdate(snapshot, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toBeNull();
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).not.toHaveBeenCalled();
  });

  it('registers the android_ongoing token on a successful start', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }], 0);
    androidSink.startOrUpdate(snapshot, CTX);
    await flushAsync();

    expect(delivery.registerTokens).toHaveBeenCalledTimes(1);
    expect(delivery.registerTokens).toHaveBeenCalledWith(snapshot, CTX.organizationId, CTX.userId);
    expect(delivery.unregisterTokens).not.toHaveBeenCalled();
  });

  it('does not register tokens when permission is denied', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();

    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });
});

/**
 * The Approve control while a permission waits, and its removal. The merged
 * sink takes the action from the recorded waiting ask — the same record the
 * headless answer reads — so these cases record one, and the Open deep link
 * rides beside the label.
 */
describe('androidSink approve action', () => {
  const PERMISSION = snapshotFor([{ status: 'permission' }], 0);

  it('passes the Approve label while a permission waits and drops it once answered', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_approve' }));
    androidSink.startOrUpdate(PERMISSION, CTX);
    await flushAsync();
    expect(mocks.getNotification()?.approveLabel).toBe(i18n.t('common.approve'));
    expect(mocks.getNotification()?.approveSessionId).toBe('ses_approve');
    expect(mocks.getNotification()?.approvePermissionId).toBe('perm_1');
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '1 Needs input',
        text: '',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions/ses_approve',
        approveLabel: i18n.t('common.approve'),
        approveSessionId: 'ses_approve',
        approvePermissionId: 'perm_1',
        compactText: '1',
      }),
      'needs-input',
      true,
      true,
      true
    );

    // Answered elsewhere: the record is gone, so the next publish drops Approve.
    recordWaitingAsk(null);
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);
    await flushAsync();
    expect(mocks.getNotification()?.approveLabel).toBeNull();
    expect(mocks.native.updateWithNeedsInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: '1 Working',
        text: '',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions',
        approveLabel: null,
        compactText: '1',
      }),
      'agent-progress',
      false,
      0,
      false
    );
  });

  it('passes the Approve label when the pending start is retried at foreground', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_retry' }));
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(PERMISSION, CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    await handleAppStateActive();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '1 Needs input',
        text: '',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions/ses_retry',
        approveLabel: i18n.t('common.approve'),
        compactText: '1',
      }),
      'needs-input',
      true,
      true,
      true
    );
  });

  it('passes no Approve label for a question-only wait or no wait', async () => {
    recordWaitingAsk(waitingAsk({ status: 'question', kiloSessionId: 'ses_question' }));
    androidSink.startOrUpdate(snapshotFor([{ status: 'question' }], 0), CTX);
    await flushAsync();
    expect(mocks.getNotification()?.approveLabel).toBeNull();
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '1 Needs input',
        text: '',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions/ses_question',
        approveLabel: null,
        compactText: '1',
      }),
      'needs-input',
      true,
      true,
      true
    );

    recordWaitingAsk(null);
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 1), CTX);
    await flushAsync();
    expect(mocks.getNotification()?.approveLabel).toBeNull();
  });

  it('adds the label through the publish path once the notification is up', async () => {
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();
    expect(mocks.getNotification()?.approveLabel).toBeNull();

    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_late' }));
    androidSink.publish(snapshotFor([{ status: 'permission' }], 1));
    expect(mocks.getNotification()?.approveLabel).toBe(i18n.t('common.approve'));
    expect(mocks.native.updateWithNeedsInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: '1 Needs input',
        text: '',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions/ses_late',
        approveLabel: i18n.t('common.approve'),
        compactText: '1',
      }),
      'needs-input',
      true,
      0,
      true
    );
  });

  it('drops the label when a terminal republish has no eligible work', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_done' }));
    androidSink.startOrUpdate(PERMISSION, CTX);
    await flushAsync();
    expect(mocks.getNotification()?.approveLabel).toBe(i18n.t('common.approve'));

    // Work stopped being eligible while the ask record was still there (the
    // background delivery path publishes without reselecting the ask). The
    // surface is terminal now, so it must not offer an action it no longer
    // reports; Open stays, because the deep link is still the only route back.
    androidSink.publish(snapshotFor([], 1));

    expect(mocks.getNotification()?.approveLabel).toBeNull();
    expect(mocks.native.updateWithNeedsInput).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'No agents waiting',
        text: '',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions/ses_done',
        approveLabel: null,
        compactText: null,
      }),
      'agent-progress',
      false,
      expect.any(Number),
      false
    );
  });
});

describe('androidSink app-state retry', () => {
  it('restarts pending work and registers tokens once permission is granted', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    const snapshot = snapshotFor([{ status: 'busy' }], 0);
    androidSink.startOrUpdate(snapshot, CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    await handleAppStateActive();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(delivery.registerTokens).toHaveBeenCalledWith(snapshot, CTX.organizationId, CTX.userId);
  });

  it('does not restart pending work while permission is still denied', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();

    await handleAppStateActive();

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });

  it('starts from the newer stored snapshot when work changed while the start was pending', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    const deferred = snapshotFor([{ status: 'busy' }], 0);
    androidSink.startOrUpdate(deferred, CTX);
    await flushAsync();
    const newer = snapshotFor([{ status: 'permission' }, { status: 'busy' }], 1);
    androidSink.publish(newer);

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    await handleAppStateActive();

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.getNotification()).toMatchObject({
      title: '1 Needs input',
      text: '1 Working',
      channelId: 'needs-input',
    });
    expect(delivery.registerTokens).toHaveBeenCalledWith(newer, CTX.organizationId, CTX.userId);
  });

  it('does not start when the authoritative stored snapshot is no longer eligible', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();
    const privacy = snapshotFor([{ status: 'busy' }], 1, 'privacy');
    mocks.native.setWidgetSnapshot(JSON.stringify(privacy), 0);

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    await handleAppStateActive();

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(delivery.registerTokens).not.toHaveBeenCalled();
  });

  it('re-reads the stored snapshot after channel setup before posting', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();
    const beforeChannels = snapshotFor([{ status: 'busy' }], 1);
    androidSink.publish(beforeChannels);
    const channels = Promise.withResolvers<boolean>();
    mocks.ensureAndroidNotificationChannels.mockReturnValueOnce(channels.promise);

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    const retry = handleAppStateActive();
    await flushAsync();
    const duringChannels = snapshotFor([{ status: 'permission' }], 2);
    mocks.native.setWidgetSnapshot(JSON.stringify(duringChannels), 0);
    channels.resolve(true);
    await retry;

    expect(mocks.getNotification()).toMatchObject({
      title: '1 Needs input',
      text: '',
      channelId: 'needs-input',
    });
    expect(delivery.registerTokens).toHaveBeenCalledWith(
      duringChannels,
      CTX.organizationId,
      CTX.userId
    );
  });
});

/** The working row's count — the rows always carry all three states in order. */
function runningCount(): string | undefined {
  return getCurrentWidgetProps()?.countLines.find(line => line.kind === 'running')?.count;
}

describe('androidSink notification actions', () => {
  it('passes Approve and Open with the recorded session deep link for a cloud-agent permission', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_approve' }));
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      openLabel: i18n.t('glanceable.openSession'),
      openUrl: 'kiloapp:///cloud/sessions/ses_approve',
      approveLabel: i18n.t('common.approve'),
    });
  });

  it('passes Open only for a question', async () => {
    recordWaitingAsk(waitingAsk({ status: 'question', kiloSessionId: 'ses_question' }));
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      openUrl: 'kiloapp:///cloud/sessions/ses_question',
      approveLabel: null,
    });
  });

  it('passes Open only when the recorded permission is not a cloud-agent row', async () => {
    recordWaitingAsk(waitingAsk({ isCloudAgent: false, kiloSessionId: 'ses_local' }));
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      openUrl: 'kiloapp:///cloud/sessions/ses_local',
      approveLabel: null,
    });
  });

  it('passes Open only when no ask is recorded', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject(noAskActions());
  });

  it('carries the recorded session id only in the Open intent', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_secret' }));
    androidSink.publish(MIXED);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    const notification = mocks.getNotification();
    expect(notification?.openUrl).toBe('kiloapp:///cloud/sessions/ses_secret');
    expect(
      JSON.stringify({
        title: notification?.title,
        text: notification?.text,
        openLabel: notification?.openLabel,
        approveLabel: notification?.approveLabel,
        compactText: notification?.compactText,
      })
    ).not.toContain('ses_secret');
    expect(getCurrentWidgetProps()?.accessibilityLabel).not.toContain('ses_secret');
  });
});

describe('androidSink action notice', () => {
  it('prefixes the notice to the next notification republish', async () => {
    recordWaitingAsk(waitingAsk());
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    setGlanceableActionNotice('Approval failed');
    androidSink.startOrUpdate({ ...MIXED, revision: 2, running: 5 }, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: 'Approval failed',
    });
  });

  it('drops the notice once the counts reach zero', async () => {
    recordWaitingAsk(waitingAsk());
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    setGlanceableActionNotice('Approval failed');

    androidSink.publish({ ...MIXED, revision: 2, needsInput: 0 });
    expect(mocks.getNotification()).toMatchObject({ title: '4 Working', text: '3 Idle' });

    androidSink.publish({ ...MIXED, revision: 3, needsInput: 3 });
    expect(mocks.getNotification()).toMatchObject({
      title: '3 Needs input',
      text: '4 Working · 3 Idle',
    });
  });

  it('drops the notice when the recorded ask changes', async () => {
    recordWaitingAsk(waitingAsk());
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    setGlanceableActionNotice('Approval failed');

    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_other' }));
    androidSink.startOrUpdate({ ...MIXED, revision: 2, running: 5 }, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: '5 Working · 3 Idle',
    });
  });

  it('prefixes the notice only after it is set', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();

    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: '4 Working · 3 Idle',
    });
  });
});

describe('renderStoredSnapshotWithNotice', () => {
  it('renders the stored snapshot with the failure line and Approve, with no fresh publish', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_retry' }));
    // The app persisted this on its last publish; a headless process reads the
    // counts back from Android's own storage instead of fetching them again.
    mocks.native.setWidgetSnapshot(JSON.stringify(MIXED), 0);
    setGlanceableActionNotice('Approval failed');

    // The headless task finishes when this resolves, so the render must be on
    // the notification by then: no flush, no fire-and-forget.
    await renderStoredSnapshotWithNotice(CTX);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalled();
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '2 Needs input',
        text: 'Approval failed',
        openLabel: i18n.t('glanceable.openSession'),
        openUrl: 'kiloapp:///cloud/sessions/ses_retry',
        approveLabel: i18n.t('common.approve'),
        compactText: '2',
      }),
      'needs-input',
      true,
      true,
      true
    );
    expect(mocks.native.updateWithNeedsInput).not.toHaveBeenCalled();
  });

  it('renders the failure line after the stored snapshot expired, while the card stays', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_expired' }));
    mocks.native.setWidgetSnapshot(JSON.stringify(MIXED), 0);
    setGlanceableActionNotice('Approval failed');
    // An eligible card is posted ongoing with no native deadline, so it is still
    // in the shade with its Approve action after the snapshot's `expiresAt`. The
    // failure line that tap draws must still reach it.
    vi.setSystemTime(NOW + 28_800_001);

    await renderStoredSnapshotWithNotice(CTX);

    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: 'Approval failed',
      approveLabel: i18n.t('common.approve'),
    });
  });

  it('updates an active notification when the revision did not change', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_live' }));
    androidSink.publish(MIXED);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    mocks.native.startWithNeedsInput.mockClear();

    setGlanceableActionNotice('Approval failed');
    await renderStoredSnapshotWithNotice(CTX);

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: 'Approval failed',
      approveLabel: i18n.t('common.approve'),
    });
  });

  it('updates an active notification after the stored snapshot expired', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_live' }));
    androidSink.publish(MIXED);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.native.startWithNeedsInput).toHaveBeenCalledTimes(1);
    mocks.native.startWithNeedsInput.mockClear();

    setGlanceableActionNotice('Approval failed');
    vi.setSystemTime(NOW + 28_800_001);
    await renderStoredSnapshotWithNotice(CTX);

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).toHaveBeenCalledTimes(1);
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: 'Approval failed',
      approveLabel: i18n.t('common.approve'),
    });
  });

  it('reads Approving… on a retry, not the previous failure line', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_retry' }));
    mocks.native.setWidgetSnapshot(JSON.stringify(MIXED), 0);
    setGlanceableActionNotice('Approval failed');

    setGlanceableActionApproving(true);
    await renderStoredSnapshotWithNotice(CTX);

    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: i18n.t('glanceable.approving'),
      textIsError: false,
    });
  });

  it('makes no native call when nothing is stored', async () => {
    setGlanceableActionNotice('Approval failed');

    await renderStoredSnapshotWithNotice(CTX);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalled();
    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).not.toHaveBeenCalled();
  });
});

describe('the Home widget Approve on the ongoing card', () => {
  afterEach(() => {
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
  });

  it('reads Approving… without Approve while the widget answers, then the retry line', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_widget' }));
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: 'approving' });
    androidSink.publish(MIXED);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: i18n.t('glanceable.approving'),
      textIsError: false,
      approveLabel: null,
    });

    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: 'couldNotApprove' });
    await renderStoredSnapshotWithNotice(CTX);
    expect(mocks.getNotification()).toMatchObject({
      text: i18n.t('glanceable.approveFailed'),
      textIsError: true,
      approveLabel: i18n.t('common.approve'),
    });
  });

  it('offers Approve again on the posted card once the widget Approve settles', async () => {
    recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_widget' }));
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: 'approving' });
    androidSink.publish(MIXED);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.getNotification()).toMatchObject({ approveLabel: null });

    // The approve failed in a way that leaves the ask open; no snapshot follows.
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
    refreshPostedCardAction();
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      textIsError: false,
      approveLabel: i18n.t('common.approve'),
    });
    expect(mocks.getNotification()?.text).not.toBe(i18n.t('glanceable.approving'));
  });

  it.each(['approving', 'couldNotApprove'] as const)(
    'drops stale widget %s feedback when the waiting ask changes',
    async feedback => {
      recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_old' }));
      setSurfaceExtras({ newestSessionTitle: null, actionFeedback: feedback });
      recordWaitingAsk(waitingAsk({ kiloSessionId: 'ses_new' }));

      androidSink.publish(MIXED);
      androidSink.startOrUpdate(MIXED, CTX);
      await flushAsync();

      expect(getCurrentWidgetProps()?.actionFeedback).toBeNull();
      expect(mocks.getNotification()).toMatchObject({
        title: '2 Needs input',
        text: '4 Working · 3 Idle',
        textIsError: false,
        approveLabel: i18n.t('common.approve'),
      });
    }
  );
});

describe('androidSink widget publish and end', () => {
  it('publishes the widget snapshot on every publish', () => {
    androidSink.publish(snapshotFor([{ status: 'busy' }], 0));

    expect(mocks.requestWidgetUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.requestWidgetUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ widgetName: 'ActiveAgentsWidget' })
    );
    expect(getCurrentWidgetProps()?.statusLine).toBeNull();
    expect(runningCount()).toBe('1');
  });

  it('renders a native privacy blank immediately over an earlier publish', () => {
    androidSink.publish(MIXED);
    expect(runningCount()).toBe('4');

    const privacy = snapshotFor([], MIXED.revision + 1, 'privacy');
    mocks.native.setWidgetSnapshot(JSON.stringify(privacy), 0);

    expect(getCurrentWidgetProps()?.statusLine).toBe('Open Kilo to see agents');
    expect(getCurrentWidgetProps()?.countLines).toEqual([]);
  });

  it('renders a restored native snapshot immediately over an earlier publish', () => {
    androidSink.publish(MIXED);
    expect(runningCount()).toBe('4');

    const restored = snapshotFor([{ status: 'busy' }], MIXED.revision + 1);
    mocks.native.setWidgetSnapshot(JSON.stringify(restored), Date.parse(restored.expiresAt));

    expect(runningCount()).toBe('1');
    expect(getCurrentWidgetProps()?.statusLine).toBeNull();
  });

  it('publishes the last-known time and retained counts through the native bridge', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    androidSink.publish({ ...MIXED, revision: 2, status: 'stale' });

    const notification = mocks.getNotification();
    expect(notification).toMatchObject({ title: '2 Needs input', text: '4 Working · 3 Idle' });
    // The template comes from the whole footer message, so the bare prefix key
    // the Live Activity still uses cannot satisfy this line.
    const template = i18n.t('glanceable.footer.lastKnown', { time: '\u0000' });
    const [head = '', tail = ''] = template.split('\u0000');
    expect(head).not.toBe('');
    expect(notification?.subText?.startsWith(head)).toBe(true);
    expect(notification?.subText?.endsWith(tail)).toBe(true);
    expect(notification?.compactText).toBe('2');
    expect(getCurrentWidgetProps()?.accessibilityLabel).toContain(
      '2 Needs input, 4 Working, 3 Idle, Open agents'
    );
  });

  it.each([
    ['privacy', 'Open Kilo to see agents'],
    ['signed_out', 'Sign in to see agents'],
  ] as const)('cancels both deadlines immediately for %s', async (status, copy) => {
    androidSink.publish(MIXED);
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    androidSink.publish(snapshotFor([], 1));
    expect(mocks.getRequestedNotificationDeadline()).toBe(NOW + 8000);

    androidSink.publish(snapshotFor([], 2, status));
    expect(mocks.getNotification()).toBeNull();
    expect(mocks.getRequestedNotificationDeadline()).toBeNull();
    expect(mocks.getWidgetDeadline()).toBe(0);
    vi.setSystemTime(NOW + 28_800_001);
    expect(getCurrentWidgetProps()?.statusLine).toBe(copy);
    expect(getCurrentWidgetProps()?.countLines).toEqual([]);
    androidSink.endImmediate();
    expect(mocks.getNotification()).toBeNull();
  });

  it('does not update the notification from publish before it has started', () => {
    androidSink.publish(snapshotFor([], 1));

    expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    expect(mocks.native.updateWithNeedsInput).not.toHaveBeenCalled();
  });

  it('dismisses a leftover native notification for an ineligible snapshot', () => {
    androidSink.publish(snapshotFor([], 1));

    expect(mocks.native.end).toHaveBeenCalledTimes(1);
  });

  it('dismisses a leftover native card when only idle work remains after a restart', () => {
    // A previous JS process posted the card; the fresh process has no
    // notificationActive flag, so publish must cancel the native record.
    androidSink.publish(snapshotFor([{ status: 'idle' }], 0));

    expect(mocks.native.end).toHaveBeenCalledTimes(1);
  });

  it('ends the ongoing card when the last agent goes idle and keeps the widget', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.getNotification()).not.toBeNull();

    androidSink.publish(snapshotFor([{ status: 'idle' }], MIXED.revision));
    expect(mocks.getNotification()).toMatchObject({
      title: i18n.t('glanceable.empty'),
      text: '',
      compactText: null,
    });
    expect(mocks.getRequestedNotificationDeadline()).toBe(NOW + 8000);

    vi.setSystemTime(NOW + 8000);
    androidSink.publish(snapshotFor([{ status: 'idle' }], MIXED.revision + 1));
    expect(mocks.getNotification()).toBeNull();
    expect(getCurrentWidgetProps()?.countLines.find(line => line.kind === 'idle')?.count).toBe('1');
  });

  it('keeps the widget truthful after end', () => {
    androidSink.publish(snapshotFor([{ status: 'busy' }], 0));
    expect(getCurrentWidgetProps()).not.toBeNull();

    androidSink.endImmediate();
    expect(mocks.native.end).toHaveBeenCalledTimes(1);
    expect(getCurrentWidgetProps()).not.toBeNull();
    expect(runningCount()).toBe('1');
  });

  it('ends the ongoing notification without removing widget delivery', async () => {
    androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
    await flushAsync();
    expect(mocks.getNotification()).not.toBeNull();

    androidSink.endImmediate();
    await flushAsync();
    expect(mocks.getNotification()).toBeNull();
    expect(subscriptions).toEqual(new Set(['scope']));
  });

  it.each([
    ['happy', snapshotFor([{ status: 'busy' }], 0)],
    ['stale', snapshotFor([{ status: 'busy' }], 0, 'stale')],
  ] as const)('hands Android the original %s expiry without a JS timer', (_label, snapshot) => {
    androidSink.publish(snapshot);
    expect(mocks.getWidgetDeadline()).toBe(NOW + 28_800_000);
    expect(vi.getTimerCount()).toBe(0);

    vi.setSystemTime(NOW + 28_799_999);
    expect(runningCount()).toBe('1');
    vi.setSystemTime(NOW + 28_800_000);
    expect(getCurrentWidgetProps()?.statusLine).toBe('Status expired');
    expect(getCurrentWidgetProps()?.countLines).toEqual([]);
    expect(getCurrentWidgetProps()?.home).toMatchObject({
      primaryKind: 'running',
      primaryCount: 1,
      stale: true,
      checkedAt: snapshot.updatedAt,
      canCreate: true,
    });
  });

  it('replaces the old widget deadline and keeps it when only the notification ends', () => {
    androidSink.publish(MIXED);
    const newer = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW + 60_000,
      previousRevision: MIXED.revision,
    });
    androidSink.publish(newer);
    androidSink.endImmediate();
    expect(mocks.getWidgetDeadline()).toBe(NOW + 28_860_000);
    vi.setSystemTime(NOW + 28_800_000);
    expect(runningCount()).toBe('1');
    expect(mocks.getNotification()).toBeNull();
  });

  it('does not extend the successful deadline when stale data is published later', () => {
    androidSink.publish(MIXED);
    vi.setSystemTime(NOW + 60_000);
    androidSink.publish({ ...MIXED, status: 'stale', revision: 2 });
    expect(mocks.getWidgetDeadline()).toBe(NOW + 28_800_000);
    expect(getCurrentWidgetProps()?.countLines.at(0)?.count).toBe('2');
    vi.setSystemTime(NOW + 28_800_000);
    expect(getCurrentWidgetProps()?.countLines).toEqual([]);
  });

  it('passes an eight-second terminal timeout that survives clearing JS state', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    androidSink.publish(snapshotFor([], 1));
    _resetAndroidSinkForTests();

    expect(mocks.getNotification()).toMatchObject({
      title: 'No agents waiting',
      text: '',
      compactText: null,
    });
    expect(mocks.getRequestedNotificationDeadline()).toBe(NOW + 8000);
    expect(mocks.getWidgetDeadline()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the first terminal deadline across later empty updates', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    androidSink.publish(snapshotFor([], 1));
    vi.setSystemTime(NOW + 4000);
    androidSink.publish(snapshotFor([], 2));
    expect(mocks.getRequestedNotificationDeadline()).toBe(NOW + 8000);
    vi.setSystemTime(NOW + 8000);
    androidSink.publish(snapshotFor([], 3));
    expect(mocks.getNotification()).toBeNull();
  });

  it('allows the same terminal revision to retry after a native post rejects', async () => {
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    const empty = snapshotFor([], 1);
    mocks.native.updateWithNeedsInput.mockImplementationOnce(() => {
      throw new Error('Cannot persist the active agents notification timeout');
    });

    expect(() => {
      androidSink.publish(empty);
    }).toThrow('Cannot persist the active agents notification timeout');
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: '4 Working · 3 Idle',
    });
    expect(mocks.getRequestedNotificationDeadline()).toBeNull();

    vi.setSystemTime(NOW + 3000);
    androidSink.publish(empty);
    expect(mocks.getNotification()).toMatchObject({
      title: 'No agents waiting',
      text: '',
      compactText: null,
    });
    expect(mocks.getRequestedNotificationDeadline()).toBe(NOW + 8000);
  });

  it.each(['publish', 'startOrUpdate', 'JS reload'] as const)(
    'requests untimed eligible work through %s after terminal copy',
    async method => {
      androidSink.publish(MIXED);
      androidSink.startOrUpdate(MIXED, CTX);
      await flushAsync();
      androidSink.publish(snapshotFor([], 1));
      expect(mocks.getRequestedNotificationDeadline()).toBe(NOW + 8000);
      vi.setSystemTime(NOW + 4000);
      if (method === 'JS reload') {
        _resetAndroidSinkForTests();
      }
      const newer = { ...MIXED, revision: 3 };
      if (method === 'publish') {
        androidSink.publish(newer);
      } else {
        androidSink.startOrUpdate(newer, CTX);
        await flushAsync();
      }

      expect(mocks.getRequestedNotificationDeadline()).toBeNull();
      expect(mocks.getNotification()).toMatchObject({
        title: '2 Needs input',
        text: '4 Working · 3 Idle',
        compactText: '2',
      });
      expect(mocks.getWidgetDeadline()).toBe(method === 'publish' ? NOW + 28_800_000 : 0);
    }
  );

  it('rejects a pending start when its successful snapshot expires', async () => {
    const deferred = deferredPermission();
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- the test controls permission resolution
    _setPermissionReaderForTests(() => deferred.promise);
    androidSink.startOrUpdate(MIXED, CTX);
    vi.setSystemTime(NOW + 28_800_000);
    deferred.resolve('granted');
    await flushAsync();

    expect(mocks.getNotification()).toBeNull();
  });

  it('rejects a pending start after an empty snapshot cancels the work', async () => {
    const deferred = deferredPermission();
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- the test controls permission resolution
    _setPermissionReaderForTests(() => deferred.promise);
    androidSink.startOrUpdate(MIXED, CTX);
    androidSink.publish(snapshotFor([], 1));
    deferred.resolve('granted');
    await flushAsync();

    expect(mocks.getNotification()).toBeNull();
    expect(mocks.getWidgetDeadline()).toBe(0);
  });
});

describe('handleAppStateActive', () => {
  it.each<NotificationPermissionStatus>(['undetermined', 'denied'])(
    'stays silent and starts nothing for live work while permission is %s',
    async status => {
      // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
      _setPermissionReaderForTests(() => Promise.resolve(status));
      androidSink.startOrUpdate(snapshotFor([{ status: 'busy' }], 0), CTX);
      await flushAsync();

      await handleAppStateActive();

      expect(mocks.alert).not.toHaveBeenCalled();
      expect(mocks.native.startWithNeedsInput).not.toHaveBeenCalled();
    }
  );

  it('forwards the pending compact number when permission is granted on foreground', async () => {
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('denied'));
    androidSink.startOrUpdate(MIXED, CTX);
    await flushAsync();
    expect(mocks.getNotification()).toBeNull();

    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setPermissionReaderForTests(() => Promise.resolve('granted'));
    await handleAppStateActive();
    expect(mocks.getNotification()).toMatchObject({
      title: '2 Needs input',
      text: '4 Working · 3 Idle',
      ...noAskActions(),
      compactText: '2',
      channelId: 'needs-input',
      alerting: true,
      promotion: true,
    });
    expect(mocks.alert).not.toHaveBeenCalled();
  });
});
