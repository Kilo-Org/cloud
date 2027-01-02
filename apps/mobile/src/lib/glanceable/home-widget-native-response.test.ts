import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildOpaqueScopeKey,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetData,
  buildHomeWidgetPresentation,
  emptyHomeWidgetDetails,
  type HomeWidgetData,
} from '@kilocode/app-shared/home-widget';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import {
  confirmGlanceableOrgMembership,
  getTerminalBlankEpoch,
  subscribeGlanceableTerminalEnd,
} from './cleanup';
import { getLastHomeWidgetData, subscribeHomeWidgetData } from './home-widget-data';
import {
  applyHomeWidgetResponse,
  restoreNativeHomeWidgetData,
} from './home-widget-native-response';
import {
  _flushGlanceableMirrorForTests,
  _resetGlanceablePersistForTests,
  _setLastGlanceableSnapshotForTests,
  _setSecureStoreForTests,
  getLastGlanceableSnapshot,
  getLocalScopeKey,
  persistGlanceableSink,
  restorePersistedGlanceable,
} from './persist';
import { _setScopeStoreForTests } from './scope';
import {
  type ActivityTokenLifetime,
  getGlanceableDelivery,
  registerGlanceableSink,
  setGlanceableDelivery,
  unregisterGlanceableSink,
} from './sink-registry';
import {
  _flushWaitingAskMirrorForTests,
  _resetWaitingAskForTests,
  _setSecureStoreForTests as _setAskSecureStoreForTests,
  getWaitingAsk,
  recordWaitingAsk,
} from './waiting-ask';
import { GLANCEABLE_SNAPSHOT_KEY, HOME_WIDGET_DATA_KEY } from './widget-store';

const mocks = vi.hoisted(() => ({
  authEpoch: 7,
  isCurrent: vi.fn(),
  getData: vi.fn(),
}));

vi.mock('../../../modules/home-widget-refresh/bridge', () => ({
  reportHomeWidgetRefreshError: vi.fn(),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => mocks.authEpoch }));
vi.mock('@/lib/auth/sign-out-state', () => ({
  isSignOutActive: () => false,
  subscribeSignOutActive: () => () => undefined,
}));
vi.mock('./fixture-hold', () => ({ isGlanceableFixtureHeld: () => false }));
vi.mock('./home-widget-refresh', () => ({
  HomeWidgetRefresh: { isCurrent: mocks.isCurrent, getData: mocks.getData },
}));

const USER_ID = 'user-1';
const ORGANIZATION_ID = 'revoked-org';
const SCOPE_KEY = buildOpaqueScopeKey({ userId: USER_ID, organizationId: ORGANIZATION_ID });
const CONTEXT = { scopeKey: SCOPE_KEY, accountEpoch: mocks.authEpoch, generation: 'gen-1' };
const NOW = Date.parse('2026-08-27T00:00:00.000Z');

const store = new Map<string, string>();
const secureStore = {
  getItemAsync: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
  setItemAsync: (key: string, value: string) => {
    store.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    store.delete(key);
    return Promise.resolve();
  },
};

function liveSnapshot(): GlanceableAgentsSnapshot {
  return buildHomeWidgetData({
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    now: NOW,
    accountEpoch: mocks.authEpoch,
    sessions: [{ status: 'running' }],
  }).snapshot;
}

function nonTerminalResponse(): HomeWidgetData & {
  home: ReturnType<typeof buildHomeWidgetPresentation>;
  refreshAt: number;
} {
  const data = buildHomeWidgetData({
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    now: NOW,
    accountEpoch: mocks.authEpoch,
    sessions: [{ status: 'running' }],
  });
  return {
    ...data,
    home: buildHomeWidgetPresentation(data, NOW),
    refreshAt: NOW + 60_000,
  };
}

let cleanupTokenSpy = vi.fn<(lifetime: ActivityTokenLifetime) => void>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  mocks.isCurrent.mockReset().mockResolvedValue(true);
  store.clear();
  store.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  store.set(ACTIVE_USER_ID_KEY, USER_ID);
  store.set(ORGANIZATION_STORAGE_KEY, ORGANIZATION_ID);
  mocks.getData.mockReset().mockResolvedValue(null);
  _resetGlanceablePersistForTests();
  _resetWaitingAskForTests();
  _setSecureStoreForTests(secureStore);
  _setAskSecureStoreForTests(secureStore);
  _setScopeStoreForTests(secureStore);
  confirmGlanceableOrgMembership();
  cleanupTokenSpy = vi.fn<(lifetime: ActivityTokenLifetime) => void>();
  setGlanceableDelivery({
    registerScopeTokens: vi.fn<() => void>(),
    registerTokens: vi.fn<() => void>(),
    cleanupTokens: cleanupTokenSpy,
    unregisterTokens: vi.fn().mockResolvedValue({ ok: true, tokens: [] }),
  });
});

afterEach(() => {
  _resetGlanceablePersistForTests();
  _resetWaitingAskForTests();
  _setScopeStoreForTests(null);
  confirmGlanceableOrgMembership();
  vi.useRealTimers();
});

describe('applyHomeWidgetResponse', () => {
  it('runs the full terminal privacy teardown and fences the persisted scope', async () => {
    const live = liveSnapshot();
    persistGlanceableSink.publish(live);
    await _flushGlanceableMirrorForTests();
    recordWaitingAsk({
      kiloSessionId: 'ses_waiting',
      status: 'permission',
      isCloudAgent: true,
      scopeKey: SCOPE_KEY,
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      recordedAt: NOW,
      boundPermissionId: 'perm_waiting',
    });
    await _flushWaitingAskMirrorForTests();

    const terminalEnd = vi.fn<() => void>();
    const unsubscribeEnd = subscribeGlanceableTerminalEnd(terminalEnd);
    const homeChanges: (HomeWidgetData | null)[] = [];
    const unsubscribeHome = subscribeHomeWidgetData(() => {
      homeChanges.push(getLastHomeWidgetData());
    });
    const blankEpoch = getTerminalBlankEpoch();
    const delivery = getGlanceableDelivery();
    try {
      await expect(applyHomeWidgetResponse({ terminal: 'privacy' }, CONTEXT)).resolves.toBe(true);

      expect(getTerminalBlankEpoch()).toBe(blankEpoch + 1);
      expect(cleanupTokenSpy).toHaveBeenCalledWith('scope');
      expect(terminalEnd).toHaveBeenCalledTimes(1);
      expect(getWaitingAsk()).toBeNull();
      await _flushWaitingAskMirrorForTests();
      expect(store.has('glanceable-waiting-ask')).toBe(false);

      // A non-null terminal record keeps the native widget fence alive.
      const data = getLastHomeWidgetData();
      expect(data).not.toBeNull();
      expect(data?.snapshot.scopeKey).toBe('terminal:privacy');
      expect(data?.snapshot.status).toBe('privacy');
      expect(data?.details).toEqual(emptyHomeWidgetDetails());
      expect(homeChanges).not.toContain(null);

      const persisted = getLastGlanceableSnapshot();
      expect(persisted).toMatchObject({
        scopeKey: 'terminal:privacy',
        status: 'privacy',
        running: 0,
        needsInput: 0,
        idle: 0,
        newestResultKind: null,
      });
      expect(getLocalScopeKey()).toBe('terminal:privacy');
      await _flushGlanceableMirrorForTests();
      const mirrored = JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null') as {
        snapshot?: { scopeKey?: string; status?: string };
      };
      expect(mirrored.snapshot).toMatchObject({
        scopeKey: 'terminal:privacy',
        status: 'privacy',
      });

      // After a JS restart the persisted terminal fence still refuses the
      // revoked organization's live scope.
      _resetGlanceablePersistForTests();
      _setSecureStoreForTests(secureStore);
      await restorePersistedGlanceable();
      expect(getLastGlanceableSnapshot()).toMatchObject({
        scopeKey: 'terminal:privacy',
        status: 'privacy',
      });
      expect(getLocalScopeKey()).toBeNull();
    } finally {
      unsubscribeEnd();
      unsubscribeHome();
      setGlanceableDelivery(delivery);
    }
  });

  it('persists the terminal privacy fence without a registered persist sink', async () => {
    // Headless widget refresh can run before the foreground registrations load.
    _setLastGlanceableSnapshotForTests(liveSnapshot());
    const customSink = {
      publish: vi.fn(),
      startOrUpdate: vi.fn(),
      endImmediate: vi.fn(),
    };
    registerGlanceableSink(customSink);
    try {
      await expect(applyHomeWidgetResponse({ terminal: 'privacy' }, CONTEXT)).resolves.toBe(true);
      await _flushGlanceableMirrorForTests();
      expect(customSink.publish).toHaveBeenCalledWith(
        expect.objectContaining({ scopeKey: 'terminal:privacy', status: 'privacy' })
      );
      const mirrored = JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null') as {
        snapshot?: { scopeKey?: string; status?: string };
      };
      expect(mirrored.snapshot).toMatchObject({
        scopeKey: 'terminal:privacy',
        status: 'privacy',
      });
    } finally {
      unregisterGlanceableSink(customSink);
    }
  });

  it('keeps a matching non-terminal response working', async () => {
    const response = nonTerminalResponse();
    const blankEpoch = getTerminalBlankEpoch();
    await expect(applyHomeWidgetResponse(response, CONTEXT)).resolves.toBe(true);
    expect(getLastHomeWidgetData()?.snapshot).toMatchObject({
      scopeKey: SCOPE_KEY,
      status: 'happy',
    });
    expect(getTerminalBlankEpoch()).toBe(blankEpoch);
  });

  it('refuses a terminal response for another scope without running teardown', async () => {
    const otherScope = buildOpaqueScopeKey({
      userId: USER_ID,
      organizationId: 'other-org',
    });
    const blankEpoch = getTerminalBlankEpoch();
    await expect(
      applyHomeWidgetResponse({ terminal: 'privacy' }, { ...CONTEXT, scopeKey: otherScope })
    ).resolves.toBe(false);
    expect(getTerminalBlankEpoch()).toBe(blankEpoch);
    expect(cleanupTokenSpy).not.toHaveBeenCalled();
  });
});

function storedHomeWidgetData(): HomeWidgetData {
  return buildHomeWidgetData({
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    now: NOW,
    accountEpoch: mocks.authEpoch,
    sessions: [{ status: 'running' }],
  });
}

function identityHintReadCount(): { activeUser: number; organization: number } {
  return {
    activeUser: secureStore.getItemAsync.mock.calls.filter(([key]) => key === ACTIVE_USER_ID_KEY)
      .length,
    organization: secureStore.getItemAsync.mock.calls.filter(
      ([key]) => key === ORGANIZATION_STORAGE_KEY
    ).length,
  };
}

describe('restoreNativeHomeWidgetData', () => {
  it('adopts native data with the restored signed-in scope without re-reading identity hints', async () => {
    const data = storedHomeWidgetData();
    store.set(GLANCEABLE_SNAPSHOT_KEY, JSON.stringify(data.snapshot));
    await restorePersistedGlanceable();
    mocks.getData.mockResolvedValue(data);
    secureStore.getItemAsync.mockClear();

    await restoreNativeHomeWidgetData();

    expect(getLastHomeWidgetData()).toEqual(data);
    expect(identityHintReadCount()).toEqual({ activeUser: 0, organization: 0 });
  });

  it('reads the identity hints when no restored scope is cached', async () => {
    const data = storedHomeWidgetData();
    mocks.getData.mockResolvedValue(data);
    secureStore.getItemAsync.mockClear();

    await restoreNativeHomeWidgetData();

    expect(getLastHomeWidgetData()).toEqual(data);
    expect(identityHintReadCount()).toEqual({ activeUser: 1, organization: 1 });
  });

  it('treats a cached signed-out scope as no signed-in user without re-reading identity hints', async () => {
    const data = storedHomeWidgetData();
    store.set(GLANCEABLE_SNAPSHOT_KEY, JSON.stringify(data.snapshot));
    store.delete(ACTIVE_USER_ID_KEY);
    await restorePersistedGlanceable();
    mocks.getData.mockResolvedValue(data);
    secureStore.getItemAsync.mockClear();

    await restoreNativeHomeWidgetData();

    expect(getLastHomeWidgetData()).toBeNull();
    expect(identityHintReadCount()).toEqual({ activeUser: 0, organization: 0 });
  });

  it('refuses native data for another scope even with a cached scope', async () => {
    const data = storedHomeWidgetData();
    store.set(GLANCEABLE_SNAPSHOT_KEY, JSON.stringify(data.snapshot));
    await restorePersistedGlanceable();
    const otherScope = buildOpaqueScopeKey({ userId: USER_ID, organizationId: 'other-org' });
    const other = buildHomeWidgetData({
      userId: USER_ID,
      organizationId: 'other-org',
      now: NOW,
      accountEpoch: mocks.authEpoch,
      sessions: [{ status: 'running' }],
    });
    mocks.getData.mockResolvedValue({
      ...other,
      snapshot: { ...other.snapshot, scopeKey: otherScope },
    });
    secureStore.getItemAsync.mockClear();

    await restoreNativeHomeWidgetData();

    expect(getLastHomeWidgetData()).toBeNull();
    expect(identityHintReadCount()).toEqual({ activeUser: 0, organization: 0 });
  });
});
