/* eslint-disable max-lines -- one cohesive widget render suite sharing the native + widget mock harness */
import {
  buildGlanceableSnapshot,
  GLANCEABLE_SNAPSHOT_EXPIRY_MS,
  type GlanceableAgentsSnapshot,
  type GlanceableSnapshotStatusOverride,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { buildHomeWidgetData, type HomeWidgetData } from '@kilocode/app-shared/home-widget';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  _flushHomeWidgetMirrorForTests,
  _resetHomeWidgetDataForTests,
  _setHomeWidgetStoreForTests,
  rememberHomeWidgetData,
} from '@/lib/glanceable/home-widget-data';
import { setSurfaceExtras } from '@/lib/glanceable/surface-extras';

import type * as WidgetPropsModule from './widget-props';
import { type AndroidWidgetProps } from './widget-props';

const WIDGET_NAME = 'ActiveAgentsWidget';
const NOW = new Date(2026, 0, 15, 12, 0, 0).getTime();

const mocks = vi.hoisted(() => {
  let storedSnapshot: string | null = null;
  return {
    native: {
      getWidgetSnapshot: vi.fn<() => string | null>(() => storedSnapshot),
      setWidgetSnapshot: vi.fn((raw: string, _expiresAt: number) => {
        storedSnapshot = raw;
      }),
      isKeyguardWidget: vi.fn<(widgetId: number) => boolean>(() => false),
    },
    setNativeSnapshot(raw: string | null): void {
      storedSnapshot = raw;
    },
    renderCalls: [] as { props: AndroidWidgetProps; info: unknown; rtl: boolean }[],
    requestWidgetUpdate:
      vi.fn<(options: { widgetName: string; renderWidget: (info: unknown) => void }) => void>(),
  };
});

vi.mock('expo', () => ({
  requireOptionalNativeModule: () => mocks.native,
}));
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
  getCalendars: () => [{ uses24hourClock: false }],
}));
vi.mock('react-native-android-widget', () => ({
  requestWidgetUpdate: (options: { widgetName: string; renderWidget: (info: unknown) => void }) => {
    mocks.requestWidgetUpdate(options);
  },
}));
vi.mock('./active-agents-widget', () => ({
  WIDGET_NAME: 'ActiveAgentsWidget',
  renderActiveAgentsWidget: (props: AndroidWidgetProps, info: unknown, rtl: boolean) => {
    mocks.renderCalls.push({ props, info, rtl });
    return {};
  },
}));
vi.mock('./widget-props', async importOriginal => {
  const actual = await importOriginal<typeof WidgetPropsModule>();
  return {
    ...actual,
    buildCurrentWidgetProps: vi.fn((...args: Parameters<typeof actual.buildCurrentWidgetProps>) =>
      actual.buildCurrentWidgetProps(...args)
    ),
  };
});

const { getCurrentWidgetProps, invalidateWidgetPropsCache, renderWidgetNow, widgetPropsFor } =
  await import('./widget-render');
const { setWidgetSnapshot } = await import('./live-update');
const { buildCurrentWidgetProps } = await import('./widget-props');
const buildSpy = vi.mocked(buildCurrentWidgetProps);

const homeStore = {
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
};

function snapshotFor(
  sessions: { status: string; title?: string; scheduledAt?: string | null }[] = [
    { status: 'permission' },
    { status: 'busy' },
  ],
  status?: GlanceableSnapshotStatusOverride,
  now = NOW
): GlanceableAgentsSnapshot {
  return buildGlanceableSnapshot({
    sessions,
    userId: 'u1',
    organizationId: null,
    now,
    ...(status === undefined ? {} : { status }),
  });
}

function latestRenderWidget(): (info: unknown) => void {
  const call = mocks.requestWidgetUpdate.mock.calls.at(-1)?.[0];
  if (call === undefined) {
    throw new Error('requestWidgetUpdate was not called');
  }
  expect(call.widgetName).toBe(WIDGET_NAME);
  return call.renderWidget;
}

function renderInstances(count: number): void {
  const renderWidget = latestRenderWidget();
  for (let index = 0; index < count; index += 1) {
    renderWidget({ width: 172, height: 224 });
  }
}

function prime(snapshot = snapshotFor()): {
  snapshot: GlanceableAgentsSnapshot;
  props: AndroidWidgetProps;
} {
  mocks.setNativeSnapshot(null);
  setWidgetSnapshot(snapshot);
  const props = widgetPropsFor(snapshot);
  renderWidgetNow(props);
  mocks.native.getWidgetSnapshot.mockClear();
  buildSpy.mockClear();
  mocks.renderCalls.length = 0;
  return { snapshot, props };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  await i18n.changeLanguage('en');
  _resetHomeWidgetDataForTests();
  _setHomeWidgetStoreForTests(homeStore);
  homeStore.getItemAsync.mockClear();
  homeStore.setItemAsync.mockClear();
  setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
  invalidateWidgetPropsCache();
  mocks.setNativeSnapshot(null);
  mocks.native.getWidgetSnapshot.mockClear();
  mocks.native.setWidgetSnapshot.mockClear();
  mocks.native.isKeyguardWidget.mockReset().mockReturnValue(false);
  mocks.requestWidgetUpdate.mockClear();
  mocks.renderCalls.length = 0;
  buildSpy.mockClear();
});

afterEach(async () => {
  await _flushHomeWidgetMirrorForTests();
  _setHomeWidgetStoreForTests(null);
  setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
  await i18n.changeLanguage('en');
  vi.useRealTimers();
});

describe('fresh widget props reuse', () => {
  it('reuses props and RTL across placed widget instances without native reads or rebuilds', async () => {
    await i18n.changeLanguage('ar');
    const snapshot = snapshotFor();
    setWidgetSnapshot(snapshot);
    const props = widgetPropsFor(snapshot);
    renderWidgetNow(props);
    mocks.native.getWidgetSnapshot.mockClear();
    buildSpy.mockClear();
    mocks.renderCalls.length = 0;

    renderInstances(3);

    expect(mocks.native.getWidgetSnapshot).not.toHaveBeenCalled();
    expect(buildSpy).not.toHaveBeenCalled();
    expect(mocks.renderCalls).toHaveLength(3);
    const first = mocks.renderCalls[0];
    expect(first?.props).toBe(props);
    expect(mocks.renderCalls.every(call => call.props === first?.props)).toBe(true);
    expect(mocks.renderCalls.every(call => call.rtl)).toBe(true);
  });

  it('reads and rebuilds once on a delayed miss, then reuses the resolved props', () => {
    const first = snapshotFor([{ status: 'busy' }]);
    setWidgetSnapshot(first);
    const props = widgetPropsFor(first);
    renderWidgetNow(props);
    const next = buildGlanceableSnapshot({
      sessions: [{ status: 'permission' }, { status: 'permission' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: first.revision,
    });
    setWidgetSnapshot(next);
    mocks.native.getWidgetSnapshot.mockClear();
    buildSpy.mockClear();
    mocks.renderCalls.length = 0;

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls).toHaveLength(2);
    expect(mocks.renderCalls[0]?.props).toBe(mocks.renderCalls[1]?.props);
    expect(mocks.renderCalls[0]?.props.homeCopy.primaryCount).toBe('2');
  });

  it('redacts keyguard instances without mutating cached Home props', () => {
    const data = buildHomeWidgetData({
      sessions: [
        { status: 'permission', title: 'Private permission' },
        {
          status: 'scheduled',
          title: 'Private schedule',
          scheduledAt: new Date(NOW + 30 * 60_000).toISOString(),
        },
      ],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberHomeWidgetData(data);
    setWidgetSnapshot(data.snapshot);
    const props = widgetPropsFor(data.snapshot);
    renderWidgetNow(props);
    mocks.native.isKeyguardWidget.mockImplementation(widgetId => widgetId === 2);
    mocks.renderCalls.length = 0;
    const renderWidget = latestRenderWidget();
    const info = (widgetId: number) => ({ widgetId, width: 172, height: 224 });

    renderWidget(info(1));
    renderWidget(info(2));
    renderWidget(info(1));

    expect(mocks.renderCalls).toHaveLength(3);
    const [home, keyguard, homeAgain] = mocks.renderCalls;
    expect(home?.props.homeCopy.title).toBe('Private permission');
    expect(home?.props.home?.primaryTitle).toBe('Private permission');
    expect(keyguard?.props.homeCopy.title).toBeNull();
    expect(keyguard?.props.homeCopy.waitingAgents).toEqual([]);
    expect(keyguard?.props.homeCopy.scheduledAgents).toEqual([]);
    expect(keyguard?.props.homeCopy.accessibilityLabel).toBe(keyguard?.props.accessibilityLabel);
    expect(JSON.stringify(keyguard?.props)).not.toContain('Private');
    expect(keyguard?.props.homeCopy.primaryCount).toBe(home?.props.homeCopy.primaryCount);
    expect(keyguard?.props.homeCopy.primaryLabel).toBe(home?.props.homeCopy.primaryLabel);
    expect(keyguard?.props.homeCopy.secondaryCounts).toEqual(home?.props.homeCopy.secondaryCounts);
    expect(keyguard?.props.homeCopy.footer).toBe(home?.props.homeCopy.footer);
    expect(keyguard?.props.homeCopy.wake).toBe(home?.props.homeCopy.wake);
    expect(keyguard?.props.home?.canCreate).toBe(true);
    expect(keyguard?.props.actions.newAgent).toBe(true);
    expect(keyguard?.props.actions.approve).toBe(false);

    expect(homeAgain?.props).toBe(home?.props);
    expect(homeAgain?.props.homeCopy.title).toBe('Private permission');
    expect(props.homeCopy.title).toBe('Private permission');
  });

  it('fails closed to keyguard redaction when the host query throws', () => {
    const data = buildHomeWidgetData({
      sessions: [{ status: 'permission', title: 'Private permission' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberHomeWidgetData(data);
    setWidgetSnapshot(data.snapshot);
    const props = widgetPropsFor(data.snapshot);
    renderWidgetNow(props);
    mocks.native.isKeyguardWidget.mockImplementation(() => {
      throw new Error('host query failed');
    });
    mocks.renderCalls.length = 0;

    latestRenderWidget()({ widgetId: 1, width: 172, height: 224 });

    expect(mocks.renderCalls[0]?.props.homeCopy.title).toBeNull();
    expect(JSON.stringify(mocks.renderCalls[0]?.props)).not.toContain('Private');
  });

  it('keeps direct getCurrentWidgetProps calls reading native storage', () => {
    const { snapshot } = prime(snapshotFor([{ status: 'busy' }]));
    const newer = buildGlanceableSnapshot({
      sessions: [{ status: 'permission' }, { status: 'permission' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: snapshot.revision,
    });
    mocks.setNativeSnapshot(JSON.stringify(newer));
    mocks.native.getWidgetSnapshot.mockClear();

    const current = getCurrentWidgetProps();

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(current?.homeCopy.primaryCount).toBe('2');
  });
});

describe('widget props cache invalidation', () => {
  it('drops cached props when home widget data changes', () => {
    const data = buildHomeWidgetData({
      sessions: [{ status: 'busy', title: 'Alpha' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    rememberHomeWidgetData(data);
    prime(data.snapshot);
    rememberHomeWidgetData({
      snapshot: data.snapshot,
      details: { ...data.details, primaryTitle: 'Beta' },
    });
    mocks.renderCalls.length = 0;

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls[0]?.props.homeCopy.title).toBe('Beta');
    expect(mocks.renderCalls[0]?.props).toBe(mocks.renderCalls[1]?.props);
  });

  it('drops cached props when action feedback changes', () => {
    prime();
    setSurfaceExtras({ newestSessionTitle: null, actionFeedback: 'couldNotApprove' });
    mocks.renderCalls.length = 0;

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls[0]?.props.actionFeedback).toBe('couldNotApprove');
  });

  it('drops cached props when the language or RTL direction changes', async () => {
    prime();
    await i18n.changeLanguage('ar');
    mocks.renderCalls.length = 0;

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls.every(call => call.rtl)).toBe(true);
  });

  it('drops cached props when explicitly invalidated', () => {
    prime();
    invalidateWidgetPropsCache();

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
  });

  it('drops cached props after a backward clock jump', () => {
    prime();
    vi.setSystemTime(NOW - 1);

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
  });

  it('drops cached props at the bounded TTL', () => {
    const privacy = snapshotFor([], 'privacy');
    prime(privacy);
    vi.setSystemTime(NOW + 60_000);

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
  });

  it('drops cached props at the activity expiry boundary', () => {
    const almostExpired = snapshotFor(
      [{ status: 'busy' }],
      undefined,
      NOW - GLANCEABLE_SNAPSHOT_EXPIRY_MS + 30_000
    );
    prime(almostExpired);
    vi.setSystemTime(Date.parse(almostExpired.expiresAt));

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls[0]?.props.statusLine).toBe(i18n.t('glanceable.expired'));
    expect(mocks.renderCalls[0]?.props.countLines).toEqual([]);
  });

  it('drops cached props at the scheduled wake boundary before the TTL', () => {
    const wakeAt = new Date(NOW + 30_000).toISOString();
    const scheduled = snapshotFor([{ status: 'scheduled', title: 'Wake', scheduledAt: wakeAt }]);
    prime(scheduled);
    vi.setSystemTime(NOW + 30_000);

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls[0]?.props.home?.awaitingUpdate).toBe(true);
    expect(mocks.renderCalls[0]?.props.homeCopy.wake).toBe(i18n.t('glanceable.awaitingUpdate'));
  });

  it('drops cached props at a scheduled agent wake boundary before the TTL', () => {
    const base = buildHomeWidgetData({
      sessions: [{ status: 'scheduled', title: 'Later' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
    });
    const data: HomeWidgetData = {
      snapshot: base.snapshot,
      details: {
        ...base.details,
        scheduledAgents: [{ title: 'Later', scheduledAt: new Date(NOW + 30_000).toISOString() }],
      },
    };
    rememberHomeWidgetData(data);
    prime(data.snapshot);
    vi.setSystemTime(NOW + 30_000);

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls[0]?.props.homeCopy.scheduledAgents[0]?.time).toBe(
      i18n.t('glanceable.awaitingUpdate')
    );
  });

  it('drops cached props at local midnight before the TTL', () => {
    const late = new Date(2026, 0, 15, 23, 59, 30).getTime();
    vi.setSystemTime(late);
    const snapshot = snapshotFor([{ status: 'busy' }], undefined, late);
    const { props } = prime(snapshot);
    vi.setSystemTime(new Date(2026, 0, 16, 0, 0, 0).getTime());

    renderInstances(2);

    expect(mocks.native.getWidgetSnapshot).toHaveBeenCalledTimes(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(mocks.renderCalls[0]?.props.homeCopy.footer).not.toBe(props.homeCopy.footer);
  });
});
