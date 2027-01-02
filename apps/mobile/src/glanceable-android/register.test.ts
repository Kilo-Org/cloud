/* eslint-disable max-lines -- one cohesive headless widget-task suite; comments carry the layout reasoning */
// Dynamic imports deliberately exercise fresh JS process/module-loading boundaries.
import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { buildHomeWidgetData, emptyHomeWidgetDetails } from '@kilocode/app-shared/home-widget';
import { isValidElement, type JSX } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { HOME_WIDGET_DATA_KEY } from '@/lib/glanceable/widget-store';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

import type * as WidgetPropsModule from './widget-props';
import {
  collectControls,
  collectText,
  NOW,
  runWidgetClickTask,
  runWidgetTask,
  secureStore,
  snapshotFor,
  store,
} from './register.test-helpers';
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
  getCalendars: () => [{ uses24hourClock: false }],
}));
// The Android sink's side-effect import installs token delivery from the
// expo-widgets native graph; this widget-task suite replaces it.
vi.mock('@/lib/glanceable/delivery-registration', () => ({}));

const mocks = vi.hoisted(() => {
  let snapshot: string | null = null;
  let deadline = 0;
  let redrawTimes = '[]';
  const counters = { snapshotReads: 0, buildProps: 0 };
  return {
    counters,
    native: {
      setWidgetSnapshot: (next: string, expiresAt: number) => {
        snapshot = next;
        deadline = expiresAt;
        redrawTimes = '[]';
      },
      setWidgetSnapshotWithRedraw: (next: string, expiresAt: number, times: string) => {
        snapshot = next;
        deadline = expiresAt;
        redrawTimes = times;
      },
      getWidgetSnapshot: () => {
        counters.snapshotReads += 1;
        return snapshot;
      },
      getPostedChannel: () => null,
      end: vi.fn(),
      startOrUpdate: vi.fn(),
      update: vi.fn(),
      isDeviceLocked: vi.fn(),
      isKeyguardWidget: vi.fn<(widgetId: number) => boolean>(() => false),
    },
    getDeadline: () => deadline,
    getRedrawTimes: () => redrawTimes,
    resetNativeState: () => {
      snapshot = null;
      deadline = 0;
      redrawTimes = '[]';
      counters.snapshotReads = 0;
      counters.buildProps = 0;
    },
    language: { value: 'en' },
    languageLoaded: vi.fn(),
    nativeRestore: vi.fn(),
    runWidgetApprove: vi.fn(),
    linking: { openURL: vi.fn().mockResolvedValue(undefined) },
    applyResponse: vi.fn(),
    refresh: { widgetsChanged: vi.fn(), isCurrent: vi.fn() },
    registerHeadlessTask: vi.fn(),
    getWidgetInfo: vi.fn(),
    requestById: vi.fn(),
  };
});

vi.mock('@/lib/glanceable/widget-actions', () => ({ runWidgetApprove: mocks.runWidgetApprove }));
vi.mock('@/lib/glanceable/home-widget-refresh', () => ({
  HomeWidgetRefresh: mocks.refresh,
}));
vi.mock('@/lib/glanceable/home-widget-native-response', () => ({
  applyHomeWidgetResponse: mocks.applyResponse,
  restoreNativeHomeWidgetData: mocks.nativeRestore,
}));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => mocks.native }));
vi.mock('@/lib/hooks/use-language-preference', () => ({
  getResolvedLanguage: () => mocks.language.value,
  whenLanguagePreferenceLoaded: mocks.languageLoaded,
}));
vi.mock('react-native', () => ({
  AppRegistry: { registerHeadlessTask: mocks.registerHeadlessTask },
  AppState: { addEventListener: vi.fn() },
  Alert: { alert: vi.fn() },
  Linking: { openSettings: vi.fn(), openURL: mocks.linking.openURL },
}));
vi.mock('react-native-android-widget', () => ({
  requestWidgetUpdate: vi.fn().mockResolvedValue(undefined),
  requestWidgetUpdateById: mocks.requestById,
  getWidgetInfo: mocks.getWidgetInfo,
  FlexWidget: () => null,
  ImageWidget: () => null,
  OverlapWidget: () => null,
  TextWidget: () => null,
}));
vi.mock('./widget-props', async importOriginal => {
  const actual = await importOriginal<typeof WidgetPropsModule>();
  return {
    ...actual,
    buildCurrentWidgetProps: (...args: Parameters<typeof actual.buildCurrentWidgetProps>) => {
      mocks.counters.buildProps += 1;
      return actual.buildCurrentWidgetProps(...args);
    },
  };
});

function rootAccessibilityLabel(element: JSX.Element | undefined): string | undefined {
  if (element === undefined || !isValidElement<{ accessibilityLabel?: string }>(element)) {
    return undefined;
  }
  return element.props.accessibilityLabel;
}

async function registerAfterRestart(snapshot: GlanceableAgentsSnapshot | null) {
  const persist = await import('@/lib/glanceable/persist');
  const home = await import('@/lib/glanceable/home-widget-data');
  persist._setSecureStoreForTests(secureStore);
  home._setHomeWidgetStoreForTests(secureStore);
  if (snapshot !== null) {
    // A restart adopts the record and the Home-only data on the signed-in
    // scope.
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    persist.persistGlanceableSink.publish(snapshot);
    home.rememberHomeWidgetData({
      snapshot,
      details: { ...emptyHomeWidgetDetails(), approvalKey: 'a'.repeat(64) },
    });
    await Promise.resolve();
  }
  vi.resetModules();
  const freshPersist = await import('@/lib/glanceable/persist');
  const freshHome = await import('@/lib/glanceable/home-widget-data');
  freshPersist._setSecureStoreForTests(secureStore);
  freshHome._setHomeWidgetStoreForTests(secureStore);
  return import('./register');
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.resetNativeState();
  store.clear();
  mocks.language.value = 'en';
  mocks.languageLoaded.mockReset().mockResolvedValue(undefined);
  mocks.nativeRestore.mockReset().mockResolvedValue(undefined);
  mocks.applyResponse.mockReset().mockResolvedValue(false);
  mocks.refresh.isCurrent.mockReset().mockResolvedValue(true);
  mocks.refresh.widgetsChanged.mockReset().mockResolvedValue(undefined);
  mocks.getWidgetInfo.mockReset().mockResolvedValue([]);
  mocks.requestById.mockReset().mockResolvedValue(undefined);
  mocks.runWidgetApprove.mockReset();
  mocks.native.isDeviceLocked.mockReset().mockReturnValue(false);
  mocks.native.isKeyguardWidget.mockReset().mockReturnValue(false);
  // eslint-disable-next-line require-await -- mock returning a resolved promise
  secureStore.getItemAsync.mockReset().mockImplementation(async key => store.get(key) ?? null);
  // The class upgrade has run: an absent record is absent, not unreadable.
  store.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe.each([172, 360])('headless Home widget at %d dp', width => {
  it('restores counts and Home timestamps after a process restart', async () => {
    const { handleWidgetTask } = await registerAfterRestart(snapshotFor());
    const rendered = await runWidgetTask(handleWidgetTask, width);
    const text = collectText(rendered.light);
    expect(text).toEqual(expect.arrayContaining(['2', 'Needs input']));
    expect(collectControls(rendered.light)).toEqual(['New agent']);
    expect(text).not.toContain('0');
    expect(text.some(line => line.startsWith('Checked'))).toBe(true);
    expect(rendered.light.props).toMatchObject({
      clickActionData: { uri: 'kiloapp:///cloud/sessions' },
    });
  });

  it('retains counts beyond activity expiry without extending the original deadline', async () => {
    const stored = snapshotFor();
    mocks.native.setWidgetSnapshot(JSON.stringify(stored), Date.parse(stored.expiresAt));
    const { handleWidgetTask } = await registerAfterRestart(stored);
    vi.setSystemTime(Date.parse(stored.expiresAt) + 1);
    const rendered = await runWidgetTask(handleWidgetTask, width);
    expect(collectText(rendered.light)).toEqual(expect.arrayContaining(['2', 'Needs input']));
    expect(collectControls(rendered.light)).toContain('New agent');
    expect(collectText(rendered.light)).not.toContain('Status expired');
    expect(mocks.getDeadline()).toBe(Date.parse(stored.expiresAt));
  });

  it.each(['privacy', 'signed_out'] as const)(
    'prefers a native %s fence to older private storage',
    async status => {
      const old = snapshotFor();
      const { handleWidgetTask } = await registerAfterRestart(old);
      mocks.native.setWidgetSnapshot(JSON.stringify(snapshotFor([], status)), 0);
      const rendered = await runWidgetTask(handleWidgetTask, width);
      expect(collectText(rendered.light)).toContain(
        status === 'privacy' ? 'Open Kilo to see agents' : 'Sign in to see agents'
      );
      expect(collectText(rendered.light)).not.toContain('2');
      expect(collectControls(rendered.light)).toEqual([]);
    }
  );

  it.each(['{', JSON.stringify({ status: 'happy' })])(
    'rejects malformed native storage %s',
    async raw => {
      const { handleWidgetTask } = await registerAfterRestart(null);
      mocks.native.setWidgetSnapshot(raw, 0);
      const rendered = await runWidgetTask(handleWidgetTask, width);
      expect(collectText(rendered.light)).toContain('Sign in to see agents');
      expect(collectText(rendered.light)).not.toContain('2');
    }
  );

  it('rereads newer native data after an old alarm queues a task', async () => {
    const old = snapshotFor();
    const { handleWidgetTask } = await registerAfterRestart(old);
    const newer = {
      ...snapshotFor([{ status: 'busy' }]),
      updatedAt: new Date(NOW + 60_000).toISOString(),
      revision: old.revision + 1,
    };
    mocks.native.setWidgetSnapshot(JSON.stringify(newer), Date.parse(newer.expiresAt));
    const rendered = await runWidgetTask(handleWidgetTask, width);
    expect(collectText(rendered.light)).toEqual(expect.arrayContaining(['1', 'Working']));
    expect(collectText(rendered.light)).not.toContain('Needs input');
  });

  it('reuses the resolved snapshot props for the task draw', async () => {
    const { handleWidgetTask } = await registerAfterRestart(null);
    const stored = snapshotFor();
    mocks.native.setWidgetSnapshot(JSON.stringify(stored), Date.parse(stored.expiresAt));
    mocks.counters.snapshotReads = 0;
    mocks.counters.buildProps = 0;
    const rendered = await runWidgetTask(handleWidgetTask, width);
    expect(collectText(rendered.light)).toEqual(expect.arrayContaining(['2', 'Needs input']));
    // One read before the restore and one authoritative read after it; one props
    // build for the draw, not a second read/build immediately before render.
    expect(mocks.counters.snapshotReads).toBe(2);
    expect(mocks.counters.buildProps).toBe(1);
  });

  it('redraws without an approve control and opens the app for a cached click', async () => {
    const { handleWidgetTask } = await registerAfterRestart(snapshotFor());
    const renders = await runWidgetClickTask(handleWidgetTask, width, 'approve');
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
    expect(renders).toHaveLength(1);
    const rendered = renders[0]?.light;
    expect(collectControls(rendered)).toEqual(['New agent']);
    expect(collectText(rendered)).toEqual(expect.arrayContaining(['2', 'Needs input']));
    expect(rendered?.props).toMatchObject({
      clickActionData: { uri: 'kiloapp:///cloud/sessions' },
    });
    expect(mocks.linking.openURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
  });

  it('stays settled when a cached approve click cannot open an Activity', async () => {
    mocks.linking.openURL.mockRejectedValueOnce(new Error('no activity'));
    const { handleWidgetTask } = await registerAfterRestart(snapshotFor());
    const renders = await runWidgetClickTask(handleWidgetTask, width, 'approve');
    expect(renders).toHaveLength(1);
    expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  });
});

it('applies the selected language before a headless render', async () => {
  mocks.language.value = 'ar';
  const { handleWidgetTask } = await registerAfterRestart(snapshotFor());
  await runWidgetTask(handleWidgetTask, 172);
  const { i18n } = await import('@/i18n');
  expect(i18n.language).toBe('ar');
});

it('starts language, native, scope, and persisted Home reads before awaiting any', async () => {
  const stored = snapshotFor();
  mocks.native.setWidgetSnapshot(JSON.stringify(stored), Date.parse(stored.expiresAt));
  const { handleWidgetTask } = await registerAfterRestart(stored);

  const started = new Set<string>();
  let releaseLanguage = (): void => {
    // Replaced by the language gate executor before it is awaited.
  };
  const languageGate = new Promise<void>(resolve => {
    releaseLanguage = resolve;
  });
  let releaseNative = (): void => {
    // Replaced by the native gate executor before it is awaited.
  };
  const nativeGate = new Promise<void>(resolve => {
    releaseNative = resolve;
  });
  let releaseScope = (): void => {
    // Replaced by the scope gate executor before it is awaited.
  };
  const scopeGate = new Promise<void>(resolve => {
    releaseScope = resolve;
  });
  let releaseHome = (): void => {
    // Replaced by the Home gate executor before it is awaited.
  };
  const homeGate = new Promise<void>(resolve => {
    releaseHome = resolve;
  });
  mocks.languageLoaded.mockImplementation(async () => {
    started.add('language');
    await languageGate;
  });
  mocks.nativeRestore.mockImplementation(async () => {
    started.add('native');
    await nativeGate;
  });
  secureStore.getItemAsync.mockImplementation(async key => {
    if (key === ACTIVE_USER_ID_KEY) {
      started.add('scope');
      await scopeGate;
    } else if (key === HOME_WIDGET_DATA_KEY) {
      started.add('home');
      await homeGate;
    }
    return store.get(key) ?? null;
  });

  const task = handleWidgetTask({
    widgetAction: 'WIDGET_UPDATE',
    widgetInfo: {
      widgetName: 'ActiveAgentsWidget',
      widgetId: 1,
      width: 172,
      height: 224,
      screenInfo: {
        screenWidthDp: 400,
        screenHeightDp: 800,
        density: 2,
        densityDpi: 320,
        fontScale: 1,
      },
    },
    renderWidget: () => undefined,
  });
  const startedBeforeAnyResolved = new Set(started);
  releaseLanguage();
  releaseNative();
  releaseScope();
  releaseHome();
  await task;
  expect(startedBeforeAnyResolved).toEqual(new Set(['language', 'native', 'scope', 'home']));
});

it.each(['cleared', 'restored'] as const)(
  'skips the discarded persisted Home read when the restore fence rejects a %s process',
  async mode => {
    const stored = snapshotFor();
    mocks.native.setWidgetSnapshot(JSON.stringify(stored), Date.parse(stored.expiresAt));
    const { handleWidgetTask } = await registerAfterRestart(null);
    const home = await import('@/lib/glanceable/home-widget-data');
    if (mode === 'cleared') {
      home.clearHomeWidgetData();
    } else {
      store.set(
        HOME_WIDGET_DATA_KEY,
        JSON.stringify({ snapshot: stored, details: emptyHomeWidgetDetails() })
      );
      await home.restoreHomeWidgetData(stored.scopeKey);
      expect(home.getLastHomeWidgetData()).not.toBeNull();
    }
    const readKeys: string[] = [];
    secureStore.getItemAsync.mockImplementation(key => {
      readKeys.push(key);
      return Promise.resolve(store.get(key) ?? null);
    });
    await runWidgetTask(handleWidgetTask, 172);
    expect(readKeys).not.toContain(HOME_WIDGET_DATA_KEY);
  }
);

const WIDGET = {
  widgetName: 'ActiveAgentsWidget',
  widgetId: 1,
  width: 172,
  height: 224,
  screenInfo: {
    screenWidthDp: 400,
    screenHeightDp: 800,
    density: 2,
    densityDpi: 320,
    fontScale: 1,
  },
};
const CONTEXT = {
  scopeKey: snapshotFor().scopeKey,
  accountEpoch: 1,
  generation: 'fence-generation',
};

describe('WorkManager Home-only refresh', () => {
  it('does not redraw a response rejected by the authenticated generation gate', async () => {
    const { handleHomeWidgetRefresh } = await registerAfterRestart(null);
    await handleHomeWidgetRefresh({ response: {}, ...CONTEXT });
    expect(mocks.getWidgetInfo).not.toHaveBeenCalled();
    expect(mocks.requestById).not.toHaveBeenCalled();
  });

  it('awaits each actual widget draw without starting an ongoing notification', async () => {
    const { handleHomeWidgetRefresh } = await registerAfterRestart(snapshotFor());
    const home = await import('@/lib/glanceable/home-widget-data');
    home.rememberHomeWidgetData({ snapshot: snapshotFor(), details: emptyHomeWidgetDetails() });
    mocks.applyResponse.mockResolvedValue(true);
    mocks.getWidgetInfo.mockResolvedValue([WIDGET, { ...WIDGET, widgetId: 2 }]);
    const drawn: unknown[] = [];
    mocks.requestById.mockImplementation(
      async ({ renderWidget }: { renderWidget: (info: typeof WIDGET) => Promise<unknown> }) => {
        drawn.push(await renderWidget(WIDGET));
      }
    );
    await handleHomeWidgetRefresh({ response: {}, ...CONTEXT });
    expect(drawn).toHaveLength(2);
    expect(mocks.refresh.isCurrent).toHaveBeenCalledTimes(2);
    expect(mocks.native.startOrUpdate).not.toHaveBeenCalled();
    expect(mocks.native.update).not.toHaveBeenCalled();
  });

  it('checks the native generation once per widget and skips the rest once stale', async () => {
    const { handleHomeWidgetRefresh } = await registerAfterRestart(snapshotFor());
    const home = await import('@/lib/glanceable/home-widget-data');
    home.rememberHomeWidgetData({ snapshot: snapshotFor(), details: emptyHomeWidgetDetails() });
    mocks.applyResponse.mockResolvedValue(true);
    mocks.getWidgetInfo.mockResolvedValue([WIDGET, { ...WIDGET, widgetId: 2 }]);
    mocks.refresh.isCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const drawn: unknown[] = [];
    mocks.requestById.mockImplementation(
      async ({ renderWidget }: { renderWidget: (info: typeof WIDGET) => Promise<unknown> }) => {
        drawn.push(await renderWidget(WIDGET));
      }
    );
    await handleHomeWidgetRefresh({ response: {}, ...CONTEXT });
    expect(drawn).toHaveLength(1);
    expect(mocks.refresh.isCurrent).toHaveBeenCalledTimes(2);
  });

  it('cancels native scheduling when no widget remains', async () => {
    const { handleHomeWidgetRefresh } = await registerAfterRestart(snapshotFor());
    const home = await import('@/lib/glanceable/home-widget-data');
    home.rememberHomeWidgetData({ snapshot: snapshotFor(), details: emptyHomeWidgetDetails() });
    mocks.applyResponse.mockResolvedValue(true);
    await handleHomeWidgetRefresh({ response: {}, ...CONTEXT });
    expect(mocks.refresh.widgetsChanged).toHaveBeenCalledOnce();
  });

  it('hands a landed Home-only refresh and its redraw boundaries to native storage', async () => {
    const { handleHomeWidgetRefresh } = await registerAfterRestart(snapshotFor());
    const home = await import('@/lib/glanceable/home-widget-data');
    const refreshed = snapshotFor([{ status: 'busy' }]);
    home.rememberHomeWidgetData({ snapshot: refreshed, details: emptyHomeWidgetDetails() });
    mocks.applyResponse.mockResolvedValue(true);
    mocks.getWidgetInfo.mockResolvedValue([WIDGET]);

    await handleHomeWidgetRefresh({ response: {}, ...CONTEXT });

    expect(JSON.parse(mocks.native.getWidgetSnapshot() ?? 'null')).toEqual(refreshed);
    expect(mocks.getDeadline()).toBe(Date.parse(refreshed.expiresAt));
    const times = JSON.parse(mocks.getRedrawTimes()) as number[];
    expect(times).toContain(NOW + 30 * 60_000);
  });

  it('redacts keyguard titles while preserving Home titles in one refresh', async () => {
    const data = buildHomeWidgetData({
      sessions: [
        {
          status: 'scheduled',
          title: 'Private scheduled',
          scheduledAt: new Date(NOW + 30 * 60_000).toISOString(),
        },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const { handleHomeWidgetRefresh } = await registerAfterRestart(snapshotFor());
    const home = await import('@/lib/glanceable/home-widget-data');
    home.rememberHomeWidgetData(data);
    mocks.applyResponse.mockResolvedValue(true);
    const widgets = [WIDGET, { ...WIDGET, widgetId: 2 }];
    mocks.getWidgetInfo.mockResolvedValue(widgets);
    mocks.native.isKeyguardWidget.mockImplementation(widgetId => widgetId === 2);
    const rendered = new Map<number, { light: JSX.Element }>();
    mocks.requestById.mockImplementation(
      async ({
        widgetId,
        renderWidget,
      }: {
        widgetId: number;
        renderWidget: (info: (typeof widgets)[number]) => Promise<{ light: JSX.Element }>;
      }) => {
        const widget = widgets.find(candidate => candidate.widgetId === widgetId);
        if (widget !== undefined) {
          rendered.set(widgetId, await renderWidget(widget));
        }
      }
    );

    await handleHomeWidgetRefresh({ response: {}, ...CONTEXT });

    const homeText = collectText(rendered.get(1)?.light);
    const keyguardText = collectText(rendered.get(2)?.light);
    expect(homeText.join('\n')).toContain('Private scheduled');
    expect(keyguardText.join('\n')).not.toContain('Private');
    expect(JSON.stringify(rendered.get(2)?.light)).not.toContain('Private');
    expect(keyguardText).toEqual(expect.arrayContaining(['1', 'Scheduled']));
    const keyguardLabel = rootAccessibilityLabel(rendered.get(2)?.light);
    expect(keyguardLabel).not.toContain('Private');
    expect(keyguardLabel).toContain('Scheduled');
  });

  it('draws a neutral privacy refusal with no server response or private counts', async () => {
    const { handleHomeWidgetRefresh } = await registerAfterRestart(null);
    mocks.applyResponse.mockResolvedValue(true);
    mocks.getWidgetInfo.mockResolvedValue([WIDGET]);
    const rendered: string[] = [];
    mocks.requestById.mockImplementation(
      async ({
        renderWidget,
      }: {
        renderWidget: (info: typeof WIDGET) => Promise<{ light: JSX.Element }>;
      }) => {
        const representation = await renderWidget(WIDGET);
        rendered.push(...collectText(representation.light));
      }
    );
    await handleHomeWidgetRefresh({ terminal: 'privacy', ...CONTEXT });
    expect(mocks.applyResponse).toHaveBeenCalledWith({ terminal: 'privacy' }, CONTEXT);
    expect(rendered).toContain('Open Kilo to see agents');
    expect(rendered).not.toContain('2');
    expect(rendered).not.toContain('New agent');
  });
});

it('redacts private titles for a keyguard widget task while preserving Home titles and counts', async () => {
  const data = buildHomeWidgetData({
    sessions: [
      { status: 'permission', title: 'Private permission' },
      { status: 'question', title: 'Private question' },
      {
        status: 'scheduled',
        title: 'Private scheduled',
        scheduledAt: new Date(NOW + 30 * 60_000).toISOString(),
      },
    ],
    userId: 'u1',
    organizationId: null,
    now: NOW,
  });
  const { handleWidgetTask } = await registerAfterRestart(null);
  const home = await import('@/lib/glanceable/home-widget-data');
  home.rememberHomeWidgetData(data);

  mocks.native.isKeyguardWidget.mockReturnValue(false);
  const homeRendered = await runWidgetTask(handleWidgetTask, 172);
  expect(collectText(homeRendered.light).join('\n')).toContain('Private permission');

  mocks.native.isKeyguardWidget.mockReturnValue(true);
  const keyguardRendered = await runWidgetTask(handleWidgetTask, 172);
  const keyguardText = collectText(keyguardRendered.light);
  expect(keyguardText.join('\n')).not.toContain('Private');
  expect(JSON.stringify(keyguardRendered.light)).not.toContain('Private');
  expect(keyguardText).toEqual(expect.arrayContaining(['2', 'Needs input']));
  expect(collectControls(keyguardRendered.light)).toEqual(['New agent']);
  const keyguardLabel = rootAccessibilityLabel(keyguardRendered.light);
  expect(keyguardLabel).not.toContain('Private');
  expect(keyguardLabel).toContain('Needs input');

  mocks.native.isKeyguardWidget.mockReturnValue(false);
  const homeAgain = await runWidgetTask(handleWidgetTask, 172);
  expect(collectText(homeAgain.light).join('\n')).toContain('Private permission');

  home.rememberHomeWidgetData(
    buildHomeWidgetData({
      sessions: [
        {
          status: 'scheduled',
          title: 'Private scheduled',
          scheduledAt: new Date(NOW + 30 * 60_000).toISOString(),
        },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    })
  );
  const scheduledHome = await runWidgetTask(handleWidgetTask, 172);
  expect(collectText(scheduledHome.light).join('\n')).toContain('Private scheduled');

  mocks.native.isKeyguardWidget.mockReturnValue(true);
  const scheduledKeyguard = await runWidgetTask(handleWidgetTask, 172);
  expect(collectText(scheduledKeyguard.light).join('\n')).not.toContain('Private');
  expect(JSON.stringify(scheduledKeyguard.light)).not.toContain('Private');
  const scheduledLabel = rootAccessibilityLabel(scheduledKeyguard.light);
  expect(scheduledLabel).not.toContain('Private');
  expect(scheduledLabel).toContain('Scheduled');
  expect(collectControls(scheduledKeyguard.light)).toEqual(['New agent']);
});

it('renders an authorized native/Home-only record even without any activity snapshot', async () => {
  const { handleWidgetTask } = await registerAfterRestart(null);
  const home = await import('@/lib/glanceable/home-widget-data');
  home.rememberHomeWidgetData({
    snapshot: snapshotFor([{ status: 'busy' }]),
    details: emptyHomeWidgetDetails(),
  });
  const rendered = await runWidgetTask(handleWidgetTask, 172);
  expect(collectText(rendered.light)).toEqual(expect.arrayContaining(['1', 'Working']));
  expect(collectControls(rendered.light)).toEqual(['New agent']);
  expect(mocks.native.startOrUpdate).not.toHaveBeenCalled();
});

it('aborts an obsolete generation inside the final draw callback without an unhandled task failure', async () => {
  const { handleHomeWidgetRefresh } = await registerAfterRestart(null);
  const home = await import('@/lib/glanceable/home-widget-data');
  home.rememberHomeWidgetData({ snapshot: snapshotFor(), details: emptyHomeWidgetDetails() });
  mocks.applyResponse.mockResolvedValue(true);
  mocks.getWidgetInfo.mockResolvedValue([WIDGET]);
  mocks.refresh.isCurrent.mockResolvedValue(false);
  const drawn: unknown[] = [];
  mocks.requestById.mockImplementation(
    async ({ renderWidget }: { renderWidget: (info: typeof WIDGET) => Promise<unknown> }) => {
      drawn.push(await renderWidget(WIDGET));
    }
  );
  await handleHomeWidgetRefresh({ response: {}, ...CONTEXT });
  expect(drawn).toEqual([]);
  expect(mocks.refresh.isCurrent).toHaveBeenCalledTimes(1);
});

it('updates native widget membership without trying to draw a deleted widget', async () => {
  const { handleWidgetTask } = await registerAfterRestart(null);
  const renderWidget = vi.fn<(widgetComponent: unknown) => void>();
  await handleWidgetTask({ widgetInfo: WIDGET, widgetAction: 'WIDGET_DELETED', renderWidget });
  expect(mocks.refresh.widgetsChanged).toHaveBeenCalledOnce();
  expect(renderWidget).not.toHaveBeenCalled();
});

it('keeps a cached approve click on the redraw path with only the New agent control', async () => {
  const { handleWidgetTask } = await registerAfterRestart(snapshotFor());
  const renders = await runWidgetClickTask(handleWidgetTask, 172, 'approve');
  const last = renders.at(-1)?.light;
  expect(collectControls(last)).toEqual(['New agent']);
  expect(collectText(last)).not.toContain('Approving…');
  expect(mocks.runWidgetApprove).not.toHaveBeenCalled();
  expect(mocks.linking.openURL).toHaveBeenCalledWith('kiloapp:///cloud/sessions');
});

it('prefers a native snapshot published while the persisted mirror is restoring', async () => {
  const { handleWidgetTask } = await registerAfterRestart(snapshotFor());
  const live = {
    ...snapshotFor([{ status: 'busy' }]),
    updatedAt: new Date(NOW + 60_000).toISOString(),
    revision: snapshotFor().revision + 1,
  };
  let releaseRestore = (): void => {
    // Replaced by the restore gate executor before it is awaited.
  };
  let markRestoreStarted = (): void => {
    // Replaced by the started promise executor before it is awaited.
  };
  const restoreStarted = new Promise<void>(resolve => {
    markRestoreStarted = () => {
      resolve();
    };
  });
  const restoreGate = new Promise<void>(resolve => {
    releaseRestore = () => {
      resolve();
    };
  });
  let gated = false;
  secureStore.getItemAsync.mockImplementation(async key => {
    if (!gated) {
      gated = true;
      markRestoreStarted();
      await restoreGate;
    }
    return store.get(key) ?? null;
  });
  const task = handleWidgetTask({
    widgetAction: 'WIDGET_UPDATE',
    widgetInfo: {
      widgetName: 'ActiveAgentsWidget',
      widgetId: 1,
      width: 172,
      height: 224,
      screenInfo: {
        screenWidthDp: 400,
        screenHeightDp: 800,
        density: 2,
        densityDpi: 320,
        fontScale: 1,
      },
    },
    renderWidget: () => undefined,
  });
  await restoreStarted;
  mocks.native.setWidgetSnapshot(JSON.stringify(live), Date.parse(live.expiresAt));
  releaseRestore();
  await task;
  const finalRaw = mocks.native.getWidgetSnapshot();
  expect(finalRaw).not.toBeNull();
  expect(JSON.parse(finalRaw ?? '{}')).toMatchObject({ revision: live.revision });
});
