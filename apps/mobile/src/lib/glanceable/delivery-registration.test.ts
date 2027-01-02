/* eslint-disable max-lines -- one stateful delivery suite shares native mocks and remote-token state across ordering regressions */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildGlanceableSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';

const logoutMock = vi.hoisted(() => ({
  attemptLogoutReconciliation: vi.fn(),
  awaitLogoutReconciliationSettled: vi.fn(),
  hasPendingActivityUnregister: vi.fn(),
}));

const expoWidgetsMock = vi.hoisted(() => ({
  pushToStartListener: null as ((event: { activityPushToStartToken: string }) => void) | null,
  listeners: new Set<(event: { activityPushToStartToken: string }) => void>(),
}));

const trpcMock = vi.hoisted(() => ({
  registerActivityToken: { mutate: vi.fn() },
  unregisterActivityToken: { mutate: vi.fn() },
  lookupDeliveryRegistrations: { query: vi.fn() },
}));

/** The tokens one unregister call names, in either wire form. */
function unregisteredTokens(input: { token?: string; registrations?: { id: string }[] }): string[] {
  if (input.token !== undefined) {
    return [input.token];
  }
  return (input.registrations ?? []).map(row => row.id.slice(4, row.id.lastIndexOf(':')));
}

const activityMock = vi.hoisted(() => ({
  getPushToken: vi.fn(),
  addPushTokenListener: vi.fn(),
  listeners: new Set<(event: { activityId: string; pushToken: string }) => void>(),
}));

const platformMock = vi.hoisted(() => ({ OS: 'ios' as string }));

const sessionCardsMock = vi.hoisted(() => ({
  instances: [] as { getPushToken: () => Promise<string | null> }[],
}));

const authToken = vi.hoisted(() => ({
  current: null as { value: string; epoch: number } | null,
  reads: 0,
}));

/* eslint-disable import/first */
vi.mock('@/lib/auth/logout-reconciliation', () => logoutMock);
vi.mock('@/lib/auth/logout-cleanup', () => ({
  unregisterActivityTokensAndTombstone: async (
    lifetime: 'scope' | 'activity' | 'session',
    activityToken?: Promise<string | null>
  ) => {
    await getGlanceableDelivery().unregisterTokens(lifetime, activityToken);
  },
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      registerActivityToken: trpcMock.registerActivityToken,
      unregisterActivityToken: trpcMock.unregisterActivityToken,
      lookupDeliveryRegistrations: trpcMock.lookupDeliveryRegistrations,
    },
  },
}));
vi.mock('expo-widgets', () => ({
  addPushToStartTokenListener: (
    listener: (event: { activityPushToStartToken: string }) => void
  ) => {
    expoWidgetsMock.pushToStartListener = listener;
    expoWidgetsMock.listeners.add(listener);
    return { remove: () => expoWidgetsMock.listeners.delete(listener) };
  },
}));
vi.mock('@/glanceable-ios/active-agents-live-activity', () => ({
  getActiveAgentsLiveActivity: () => ({
    getInstances: () => [activityMock],
  }),
}));
vi.mock('@/glanceable-ios/session-live-activity', () => ({
  getSessionLiveActivity: () => ({ getInstances: () => sessionCardsMock.instances }),
}));
vi.mock('react-native', () => ({
  Platform: platformMock,
}));
// The unregister session gate reads the token owner, whose cold path imports the native store.
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
// A delete mints its authorization from the grant, which a Node test has none of. The suite drives
// the signed-in token through `holdAuthToken`, so the mock mints exactly that token and refuses
// once no token is held or the epoch has moved.
vi.mock('@/lib/auth/uts-api', async () => {
  const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
  return {
    kiloApiAccessToken: () => {
      authToken.reads += 1;
      const held = authToken.current;
      return held === null || held.epoch !== currentAuthEpoch()
        ? Promise.reject(new Error('not authenticated'))
        : Promise.resolve(held.value);
    },
  };
});

import { setActiveAccountUserId } from '@/lib/auth/active-account-state';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { chainSave } from '@/lib/hooks/save-chain';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

import {
  getTerminalBlankEpoch,
  writePrivacySnapshotAndEnd,
  writeSignedOutSnapshotAndEnd,
} from './cleanup';
import { ACTIVITY_RETRY_BASE_DELAY_MS } from './delivery-activity-observation';
import {
  _resetLiveActivitySwitchForTests,
  setLiveActivityEnabledValue,
  setNotificationPermissionGrantedValue,
} from './live-activity-switch';
import { GlanceablePublisher } from './publisher';
import { getGlanceableDelivery } from './sink-registry';
// Import side effect: registers the real delivery under the mocks above.
import {
  _resetDeliveryRegistrationForTests,
  _setGetDevicePushTokenForTests,
} from './delivery-registration';
import {
  _setSessionTokenIdentityStoreForTests,
  readScopeTokenIdentitiesForAccount,
  readSessionTokenIdentities,
  rememberSessionTokenIdentity,
} from './session-token-identity';
import { SESSION_TOKEN_IDENTITY_KEY } from './widget-store';
import {
  registerSessionActivityToken,
  unregisterSessionActivityToken,
} from './session-activity-tokens';
import {
  _setDevicePushTokenReaderForTests,
  isAndroidSessionTokenPending,
  registerAndroidSessionToken,
  retryAndroidSessionTokens,
  setAndroidSessionScope,
} from './session-activity-tokens-android';
/* eslint-enable import/first */

function holdAuthToken(value: string): void {
  authToken.current = { value, epoch: currentAuthEpoch() };
}

const NOW = 1_750_000_000_000;

function trackRemoteTokens(): Map<string, string | null> {
  const rows = new Map<string, string | null>();
  trpcMock.registerActivityToken.mutate.mockImplementation(
    async (input: { token: string; organizationId: string | null }) => {
      await Promise.resolve(undefined);
      rows.set(input.token, input.organizationId);
      return { success: true };
    }
  );
  trpcMock.unregisterActivityToken.mutate.mockImplementation(
    async (input: { token?: string; registrations?: { id: string }[] }) => {
      await Promise.resolve(undefined);
      for (const token of unregisteredTokens(input)) {
        rows.delete(token);
      }
      return { success: true };
    }
  );
  return rows;
}

async function flushRegistration(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

function snapshot() {
  return buildGlanceableSnapshot({
    sessions: [{ status: 'busy' }],
    userId: 'u1',
    organizationId: null,
    now: NOW,
    previousRevision: 0,
  });
}

function emitActivityToken(pushToken: string): void {
  activityMock.getPushToken.mockResolvedValue(pushToken);
  for (const listener of activityMock.listeners) {
    listener({ activityId: 'activity-1', pushToken });
  }
}

/** A lock-readable identity store that survives a simulated process restart. */
function memoryIdentityStore(initial: Record<string, string> = {}) {
  const values = new Map<string, string>([
    [WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value],
    ...Object.entries(initial),
  ]);
  return {
    values,
    store: {
      getItemAsync: (key: string) => Promise.resolve(values.get(key) ?? null),
      setItemAsync: (key: string, value: string) => {
        values.set(key, value);
        return Promise.resolve();
      },
    },
  };
}

async function setActiveUserId(userId: string): Promise<void> {
  const secureStore = await import('expo-secure-store');
  vi.mocked(secureStore.getItemAsync).mockImplementation((key: string) =>
    Promise.resolve(key === 'active-user-id' ? userId : null)
  );
}

/** Re-register a store after `_resetDeliveryRegistrationForTests` clears the module. */
function restartDelivery(store: ReturnType<typeof memoryIdentityStore>['store']): void {
  _resetDeliveryRegistrationForTests();
  _setSessionTokenIdentityStoreForTests(store);
}

describe('delivery registerTokens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformMock.OS = 'ios';
    _setGetDevicePushTokenForTests(null);
    _resetDeliveryRegistrationForTests();
    activityMock.getPushToken.mockResolvedValue('token-1');
    activityMock.listeners.clear();
    activityMock.addPushTokenListener.mockImplementation(
      (listener: (event: { activityId: string; pushToken: string }) => void) => {
        activityMock.listeners.add(listener);
        return { remove: () => activityMock.listeners.delete(listener) };
      }
    );
    trpcMock.registerActivityToken.mutate.mockResolvedValue({ success: true });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: true });
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
      async ({ activityTokens }: { activityTokens: string[] }) => {
        await Promise.resolve();
        return {
          expo: null,
          activity: activityTokens.flatMap(token => {
            const registered = trpcMock.registerActivityToken.mutate.mock.calls
              .map(([input]) => input as { token: string; sessionId?: string })
              .filter(input => input.token === token);
            if (registered.length === 0) {
              return [{ id: `reg:${token}:`, updatedAt: '1', token, sessionId: null }];
            }
            return registered.map(input => ({
              id: `reg:${token}:${input.sessionId ?? ''}`,
              updatedAt: '1',
              token,
              sessionId: input.sessionId ?? null,
            }));
          }),
        };
      }
    );
    logoutMock.attemptLogoutReconciliation.mockResolvedValue({ kind: 'no-tombstone' });
    logoutMock.awaitLogoutReconciliationSettled.mockResolvedValue(undefined);
    logoutMock.hasPendingActivityUnregister.mockResolvedValue(false);
    _resetLiveActivitySwitchForTests();
    setSignOutActive(false);
    setActiveAccountUserId(null);
    holdAuthToken('access-1');
    setNotificationPermissionGrantedValue(true);
  });

  afterEach(() => {
    _resetLiveActivitySwitchForTests();
    vi.useRealTimers();
  });

  it('does not register activity tokens once sign-out has started', async () => {
    const rows = trackRemoteTokens();
    activityMock.getPushToken.mockResolvedValue('leaving-activity');
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await vi.waitFor(() => {
      expect(rows.has('leaving-activity')).toBe(true);
    });
    setSignOutActive(true);
    try {
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'late-start' });
      emitActivityToken('late-activity');
      getGlanceableDelivery().registerTokens(snapshot(), 'org-2', 'u2');
      await flushRegistration();

      expect(rows).toEqual(new Map([['leaving-activity', 'org-1']]));
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);
    } finally {
      setSignOutActive(false);
    }
  });

  it('does not register the activity token while logout reconciliation for this sign-in is still running', async () => {
    const gate = { release: null as (() => void) | null };
    const settledGate = new Promise<void>(resolve => {
      gate.release = resolve;
    });
    logoutMock.attemptLogoutReconciliation.mockReturnValue({ kind: 'in-flight' });
    logoutMock.awaitLogoutReconciliationSettled.mockImplementation(async () => {
      await settledGate;
    });

    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');

    // Flush microtasks and a macrotask: logout reconciliation is still in
    // flight, so the activity token must not have registered.
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(logoutMock.attemptLogoutReconciliation).toHaveBeenCalledWith('u1');
    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();

    gate.release?.();
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledWith({
        token: 'token-1',
        kind: 'ios_activity',
        platform: 'ios',
        organizationId: null,
      });
    });
  });

  it('registers the device Expo push token as android_ongoing on a successful Android start', async () => {
    platformMock.OS = 'android';
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-1'));

    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledWith({
        token: 'android-token-1',
        kind: 'android_ongoing',
        platform: 'android',
        organizationId: 'org-1',
      });
    });
  });

  it('does not register on Android when the device has no push token', async () => {
    platformMock.OS = 'android';
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve(null));

    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();
  });

  it("retires only the account being torn down, leaving another account's identity alone", async () => {
    platformMock.OS = 'android';
    const recordStore = new Map<string, string>([
      ['widget-store-accessibility', 'after-first-unlock'],
      [
        SESSION_TOKEN_IDENTITY_KEY,
        JSON.stringify({
          version: 1,
          sessions: {
            'session-mine': {
              userId: 'u1',
              organizationId: null,
              version: 1,
              tokens: ['ExponentPushToken[mine]'],
            },
            'session-theirs': {
              userId: 'u2',
              organizationId: null,
              version: 2,
              tokens: ['ExponentPushToken[theirs]'],
            },
          },
        }),
      ],
    ]);
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: (key: string) => Promise.resolve(recordStore.get(key) ?? null),
      setItemAsync: (key: string, value: string) => {
        recordStore.set(key, value);
        return Promise.resolve();
      },
    });
    // The device's active user id still names the account being torn down.
    const secureStore = await import('expo-secure-store');
    vi.mocked(secureStore.getItemAsync).mockImplementation((key: string) =>
      Promise.resolve(key === 'active-user-id' ? 'u1' : null)
    );
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-now'));
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalled();
    });

    await getGlanceableDelivery().unregisterTokens('scope');

    /* The other account's token cannot be deleted with this account's
       credentials, so it is not sent and its identity stays able to name it. */
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: expect.arrayContaining([
        { id: 'reg:ExponentPushToken[mine]:', updatedAt: '1' },
      ]),
    });
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalledWith({
      registrations: expect.arrayContaining([
        { id: 'reg:ExponentPushToken[theirs]:', updatedAt: '1' },
      ]),
    });
    expect(await readSessionTokenIdentities('session-mine', null)).toEqual([]);
    expect(await readSessionTokenIdentities('session-theirs', null)).toEqual([
      'ExponentPushToken[theirs]',
    ]);
  });

  it('retains every identity in a previous-process batch whose delete failed', async () => {
    platformMock.OS = 'android';
    /* A previous process's identities: the token sets this process holds name
       neither of these rows, so only the record can. */
    const recordStore = new Map<string, string>([
      ['widget-store-accessibility', 'after-first-unlock'],
      [
        SESSION_TOKEN_IDENTITY_KEY,
        JSON.stringify({
          version: 1,
          sessions: {
            'session-a': {
              userId: 'u1',
              organizationId: null,
              version: 1,
              tokens: ['ExponentPushToken[kept-row]'],
            },
            'session-b': {
              userId: 'u1',
              organizationId: null,
              version: 2,
              tokens: ['ExponentPushToken[failed-row]'],
            },
          },
        }),
      ],
    ]);
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: (key: string) => Promise.resolve(recordStore.get(key) ?? null),
      setItemAsync: (key: string, value: string) => {
        recordStore.set(key, value);
        return Promise.resolve();
      },
    });
    // The device's active user id still names the account being torn down.
    const secureStore = await import('expo-secure-store');
    vi.mocked(secureStore.getItemAsync).mockImplementation((key: string) =>
      Promise.resolve(key === 'active-user-id' ? 'u1' : null)
    );
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-now'));
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalled();
    });
    trpcMock.unregisterActivityToken.mutate.mockImplementation(
      async (input: { token?: string; registrations?: { id: string }[] }) => {
        await Promise.resolve();
        if (unregisteredTokens(input).includes('ExponentPushToken[failed-row]')) {
          throw new Error('Request timed out');
        }
        return { success: true };
      }
    );

    const result = await getGlanceableDelivery().unregisterTokens('scope');

    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: expect.arrayContaining([
        { id: 'reg:ExponentPushToken[kept-row]:', updatedAt: '1' },
        { id: 'reg:ExponentPushToken[failed-row]:', updatedAt: '1' },
      ]),
    });
    expect(result.ok).toBe(false);
    /* A failed batch retains every identity it covered for the next cleanup. */
    expect(await readSessionTokenIdentities('session-a', null)).toEqual([
      'ExponentPushToken[kept-row]',
    ]);
    expect(await readSessionTokenIdentities('session-b', null)).toEqual([
      'ExponentPushToken[failed-row]',
    ]);
    expect(await readScopeTokenIdentitiesForAccount({ userId: 'u1' })).toEqual([
      'android-token-now',
    ]);
  });

  it('retires only identities whose rows the server no longer reports pending', async () => {
    platformMock.OS = 'android';
    const recordStore = new Map<string, string>([
      ['widget-store-accessibility', 'after-first-unlock'],
      [
        SESSION_TOKEN_IDENTITY_KEY,
        JSON.stringify({
          version: 1,
          sessions: {
            'session-a': {
              userId: 'u1',
              organizationId: null,
              version: 1,
              tokens: ['ExponentPushToken[retired-row]'],
            },
            'session-b': {
              userId: 'u1',
              organizationId: null,
              version: 2,
              tokens: ['ExponentPushToken[pending-row]'],
            },
          },
        }),
      ],
    ]);
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: (key: string) => Promise.resolve(recordStore.get(key) ?? null),
      setItemAsync: (key: string, value: string) => {
        recordStore.set(key, value);
        return Promise.resolve();
      },
    });
    const secureStore = await import('expo-secure-store');
    vi.mocked(secureStore.getItemAsync).mockImplementation((key: string) =>
      Promise.resolve(key === 'active-user-id' ? 'u1' : null)
    );
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-now'));
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalled();
    });
    trpcMock.unregisterActivityToken.mutate.mockImplementation(
      async (input: { token?: string; registrations?: { id: string }[] }) => {
        await Promise.resolve();
        if (unregisteredTokens(input).includes('ExponentPushToken[pending-row]')) {
          return {
            success: false,
            pendingRegistrationIds: ['reg:ExponentPushToken[pending-row]:'],
          };
        }
        return { success: true };
      }
    );

    const result = await getGlanceableDelivery().unregisterTokens('scope');

    expect(result).toEqual({
      ok: false,
      tokens: ['ExponentPushToken[pending-row]'],
    });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(await readSessionTokenIdentities('session-a', null)).toEqual([]);
    expect(await readSessionTokenIdentities('session-b', null)).toEqual([
      'ExponentPushToken[pending-row]',
    ]);
    expect(await readScopeTokenIdentitiesForAccount({ userId: 'u1' })).toEqual([]);
  });

  it.each(['ios', 'android'])(
    'deletes and retires a persisted %s scope token after a process restart',
    async platform => {
      platformMock.OS = platform;
      const rows = trackRemoteTokens();
      const { values, store } = memoryIdentityStore();
      const token = 'scope-restart-token';
      _setSessionTokenIdentityStoreForTests(store);
      await setActiveUserId('u1');
      _setGetDevicePushTokenForTests(async () => {
        await Promise.resolve();
        return token;
      });
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: token });
      getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
      await vi.waitFor(() => {
        expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledWith({
          token,
          kind: platform === 'ios' ? 'ios_push_to_start' : 'android_ongoing',
          platform,
          organizationId: 'org-1',
        });
      });
      await vi.waitFor(() => {
        expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);
      });

      restartDelivery(store);
      await setActiveUserId('u1');

      const result = await getGlanceableDelivery().unregisterTokens('scope');

      expect(result.ok).toBe(true);
      expect(rows.has(token)).toBe(false);
      expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
      expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
        registrations: expect.arrayContaining([{ id: `reg:${token}:`, updatedAt: '1' }]),
      });
      expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(token);
    }
  );

  it('serializes delayed identity writes so combined scope teardown does not restore retired tokens', async () => {
    platformMock.OS = 'android';
    trackRemoteTokens();
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {
          'session-mine': {
            userId: 'u1',
            organizationId: null,
            version: 1,
            tokens: ['session-retire-token'],
          },
        },
        scopes: {
          u1: { tokens: ['scope-retire-token'] },
          u2: { tokens: ['scope-keep-token'] },
        },
      }),
    });
    const firstWriteStarted = Promise.withResolvers<undefined>();
    const releaseFirstWrite = Promise.withResolvers<undefined>();
    const firstWriteFinished = Promise.withResolvers<undefined>();
    let writeCount = 0;
    _setSessionTokenIdentityStoreForTests({
      getItemAsync: store.getItemAsync,
      setItemAsync: async (key: string, value: string) => {
        writeCount += 1;
        const isFirstWrite = writeCount === 1;
        if (isFirstWrite) {
          firstWriteStarted.resolve(undefined);
          await releaseFirstWrite.promise;
        }
        await store.setItemAsync(key, value);
        if (isFirstWrite) {
          firstWriteFinished.resolve(undefined);
        }
      },
    });
    await setActiveUserId('u1');

    /* A write from before the teardown is still in flight when the teardown
       starts; hold it so its snapshot predates both retirements. */
    rememberSessionTokenIdentity(
      'session-other',
      { userId: 'u2', organizationId: null },
      'late-token'
    );
    await firstWriteStarted.promise;

    const teardown = getGlanceableDelivery().unregisterTokens('scope');
    await vi.waitFor(() => {
      expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalled();
    });
    // Let the teardown queue its own writes while the earlier one is still held.
    await flushRegistration();
    releaseFirstWrite.resolve(undefined);
    await Promise.all([firstWriteFinished.promise, teardown]);

    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('session-retire-token');
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('scope-retire-token');
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain('scope-keep-token');
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain('late-token');

    restartDelivery(store);
    expect(await readSessionTokenIdentities('session-mine', null)).toEqual([]);
    expect(await readSessionTokenIdentities('session-other', null)).toEqual(['late-token']);
    expect(await readScopeTokenIdentitiesForAccount({ userId: 'u1' })).toEqual([]);
    expect(await readScopeTokenIdentitiesForAccount({ userId: 'u2' })).toEqual([
      'scope-keep-token',
    ]);
  });

  it('keeps a persisted scope token for tombstoning while unauthenticated and deletes it after sign-in', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const token = 'scope-kept-token';
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { u1: { tokens: [token] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    await setActiveUserId('u1');
    setSignOutActive(true);
    bumpAuthEpoch();

    const unauth = await getGlanceableDelivery().unregisterTokens('scope');

    expect(unauth).toEqual({ ok: false, tokens: [token] });
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);

    setSignOutActive(false);
    holdAuthToken('access-2');
    const authed = await getGlanceableDelivery().unregisterTokens('scope');

    expect(authed).toEqual({ ok: true, tokens: [token] });
    expect(rows.has(token)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(token);
  });

  it('retains a persisted scope token whose deletion fails and retires it after a retry', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const token = 'scope-retry-token';
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { u1: { tokens: [token] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    await setActiveUserId('u1');
    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(new Error('network'));

    const failed = await getGlanceableDelivery().unregisterTokens('scope');

    expect(failed).toEqual({ ok: false, tokens: [token] });
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);

    const retried = await getGlanceableDelivery().unregisterTokens('scope');

    expect(retried).toEqual({ ok: true, tokens: [token] });
    expect(rows.has(token)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(token);
  });

  it('fences a queued scope teardown when the auth session moves to another account', async () => {
    platformMock.OS = 'android';
    const token = 'shared-device-token';
    const { values, store } = memoryIdentityStore();
    _setSessionTokenIdentityStoreForTests(store);
    setActiveAccountUserId('u-a');
    await setActiveUserId('u-a');
    const registering = Promise.withResolvers<undefined>();
    const releaseRegister = Promise.withResolvers<undefined>();
    trpcMock.registerActivityToken.mutate.mockImplementationOnce(async () => {
      registering.resolve(undefined);
      await releaseRegister.promise;
      return { success: true };
    });
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve(token));
    getGlanceableDelivery().registerTokens(snapshot(), 'org-a', 'u-a');
    await registering.promise;
    const authReadsBefore = authToken.reads;

    const teardown = getGlanceableDelivery().unregisterTokens('scope', undefined, 'u-a');
    bumpAuthEpoch();
    setActiveAccountUserId('u-b');
    await setActiveUserId('u-b');
    holdAuthToken('access-b');
    releaseRegister.resolve(undefined);

    await expect(teardown).resolves.toEqual({ ok: false, tokens: [token] });
    expect(authToken.reads).toBe(authReadsBefore);
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(await readScopeTokenIdentitiesForAccount({ userId: 'u-a' })).toEqual([token]);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);
  });

  it('fences teardown when the active account no longer matches the retiring account', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const token = 'scope-other-account';
    rows.set(token, null);
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { 'u-a': { tokens: [token] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    setActiveAccountUserId('u-b');
    await setActiveUserId('u-a');

    const result = await getGlanceableDelivery().unregisterTokens('scope', undefined, 'u-a');

    expect(result).toEqual({ ok: false, tokens: [token] });
    expect(rows.has(token)).toBe(true);
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);
  });

  it('stops a teardown and keeps identities when the auth epoch moves after lookup', async () => {
    platformMock.OS = 'android';
    const token = 'scope-epoch-moved-mid-delete';
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { 'u-a': { tokens: [token] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    setActiveAccountUserId('u-a');
    await setActiveUserId('u-a');
    trpcMock.lookupDeliveryRegistrations.query.mockImplementationOnce(
      async ({ activityTokens }: { activityTokens: string[] }) => {
        await Promise.resolve();
        bumpAuthEpoch();
        return {
          expo: null,
          activity: activityTokens.map(activityToken => ({
            id: `reg:${activityToken}:`,
            updatedAt: '1',
            token: activityToken,
            sessionId: null,
          })),
        };
      }
    );

    const result = await getGlanceableDelivery().unregisterTokens('scope', undefined, 'u-a');

    expect(result).toEqual({ ok: false, tokens: [token] });
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);
  });

  it('fences a queued activity teardown when the auth epoch moves', async () => {
    platformMock.OS = 'ios';
    setActiveAccountUserId('u-a');
    await setActiveUserId('u-a');
    const registering = Promise.withResolvers<undefined>();
    const releaseRegister = Promise.withResolvers<undefined>();
    trpcMock.registerActivityToken.mutate.mockImplementationOnce(async () => {
      registering.resolve(undefined);
      await releaseRegister.promise;
      return { success: true };
    });
    activityMock.getPushToken.mockResolvedValue(null);
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'blocking-scope-token' });
    getGlanceableDelivery().registerTokens(snapshot(), 'org-a', 'u-a');
    await registering.promise;

    const teardown = getGlanceableDelivery().unregisterTokens(
      'activity',
      Promise.resolve('queued-activity-token')
    );
    bumpAuthEpoch();
    setActiveAccountUserId('u-b');
    await setActiveUserId('u-b');
    holdAuthToken('access-b');
    releaseRegister.resolve(undefined);

    await expect(teardown).resolves.toEqual({
      ok: false,
      tokens: ['queued-activity-token'],
    });
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('still tears down while sign-out is active when the epoch and account match', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const token = 'scope-signing-out';
    rows.set(token, null);
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { 'u-a': { tokens: [token] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    setActiveAccountUserId('u-a');
    await setActiveUserId('u-a');
    setSignOutActive(true);

    const result = await getGlanceableDelivery().unregisterTokens('scope', undefined, 'u-a');

    expect(result).toEqual({ ok: true, tokens: [token] });
    expect(rows.has(token)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(token);
  });

  it('does not include or retire persisted scope tokens on an activity teardown', async () => {
    platformMock.OS = 'ios';
    const rows = trackRemoteTokens();
    const token = 'scope-activity-boundary';
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { u1: { tokens: [token] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    await setActiveUserId('u1');

    const result = await getGlanceableDelivery().unregisterTokens('activity');

    expect(result).toEqual({ ok: true, tokens: [] });
    expect(rows.has(token)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(token);
  });

  it('tears down only the retiring account persisted scope tokens', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const mine = 'scope-mine';
    const theirs = 'scope-theirs';
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: {
          u1: { tokens: [mine] },
          u2: { tokens: [theirs] },
        },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    await setActiveUserId('u1');

    const result = await getGlanceableDelivery().unregisterTokens('scope');

    expect(result).toEqual({ ok: true, tokens: [mine] });
    expect(rows.has(mine)).toBe(false);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalledWith({
      registrations: [{ id: `reg:${theirs}:`, updatedAt: '1' }],
    });
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(mine);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(theirs);
  });

  it('retires the active scope account tokens when the active user id is cleared during teardown', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const mine = 'scope-mine-cleared';
    rows.set(mine, null);
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { u1: { tokens: [mine] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    _setGetDevicePushTokenForTests(() => Promise.resolve(null));
    await setActiveUserId('u1');
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');

    const secureStore = await import('expo-secure-store');
    vi.mocked(secureStore.getItemAsync).mockResolvedValue(null);

    const result = await getGlanceableDelivery().unregisterTokens('scope');

    expect(result).toEqual({ ok: true, tokens: [mine] });
    expect(rows.has(mine)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(mine);
  });

  it('retires the active scope account tokens when the active user id is overwritten during teardown', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const mine = 'scope-mine-switched';
    const theirs = 'scope-theirs-switched';
    rows.set(mine, null);
    rows.set(theirs, null);
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: {
          u1: { tokens: [mine] },
          u2: { tokens: [theirs] },
        },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    _setGetDevicePushTokenForTests(() => Promise.resolve(null));
    await setActiveUserId('u1');
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');

    await setActiveUserId('u2');

    const result = await getGlanceableDelivery().unregisterTokens('scope');

    expect(result).toEqual({ ok: true, tokens: [mine] });
    expect(rows.has(mine)).toBe(false);
    expect(rows.has(theirs)).toBe(true);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(mine);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').toContain(theirs);
  });

  it('falls back to the caller-supplied account when the registered scope has no user id', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const mine = 'scope-mine-unidentified-scope';
    rows.set(mine, null);
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { u1: { tokens: [mine] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    _setGetDevicePushTokenForTests(() => Promise.resolve(null));
    getGlanceableDelivery().registerTokens(snapshot(), null, null);

    const secureStore = await import('expo-secure-store');
    vi.mocked(secureStore.getItemAsync).mockResolvedValue(null);

    const result = await getGlanceableDelivery().unregisterTokens('scope', undefined, 'u1');

    expect(result).toEqual({ ok: true, tokens: [mine] });
    expect(rows.has(mine)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(mine);
  });

  it('uses a caller-supplied retiring account when no scope is registered in memory', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const mine = 'scope-mine-caller';
    rows.set(mine, null);
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { u1: { tokens: [mine] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    const secureStore = await import('expo-secure-store');
    vi.mocked(secureStore.getItemAsync).mockResolvedValue(null);

    const result = await getGlanceableDelivery().unregisterTokens('scope', undefined, 'u1');

    expect(result).toEqual({ ok: true, tokens: [mine] });
    expect(rows.has(mine)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(mine);
  });

  it('serializes the cold-start retiring account read with later active user id writes', async () => {
    platformMock.OS = 'android';
    const rows = trackRemoteTokens();
    const mine = 'scope-mine-cold-start';
    rows.set(mine, null);
    const { values, store } = memoryIdentityStore({
      [SESSION_TOKEN_IDENTITY_KEY]: JSON.stringify({
        version: 1,
        sessions: {},
        scopes: { u1: { tokens: [mine] } },
      }),
    });
    _setSessionTokenIdentityStoreForTests(store);
    const secureStore = await import('expo-secure-store');
    const readStarted = Promise.withResolvers<undefined>();
    const releaseRead = Promise.withResolvers<undefined>();
    let activeUserId = 'u1';
    const order: string[] = [];
    vi.mocked(secureStore.getItemAsync).mockImplementation(async (key: string) => {
      if (key === ACTIVE_USER_ID_KEY) {
        readStarted.resolve(undefined);
        await releaseRead.promise;
        order.push('read');
        return activeUserId;
      }
      return null;
    });

    const teardown = getGlanceableDelivery().unregisterTokens('scope');
    // Sign-out queues its boundary write in the same turn, without waiting for the read to start.
    const boundaryWrite = chainSave(ACTIVE_USER_ID_KEY, () => {
      order.push('write');
      activeUserId = 'u2';
      return Promise.resolve();
    });
    await readStarted.promise;
    releaseRead.resolve(undefined);
    const [result] = await Promise.all([teardown, boundaryWrite]);

    expect(order).toEqual(['read', 'write']);
    expect(result).toEqual({ ok: true, tokens: [mine] });
    expect(rows.has(mine)).toBe(false);
    expect(values.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain(mine);
  });

  it('unregisters the recorded android_ongoing token and clears it on success', async () => {
    platformMock.OS = 'android';
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-1'));
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalled();
    });

    const result = await getGlanceableDelivery().unregisterTokens();
    expect(result).toEqual({ ok: true, tokens: ['android-token-1'] });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [{ id: 'reg:android-token-1:', updatedAt: '1' }],
    });

    // A second unregister has nothing recorded to attempt.
    const second = await getGlanceableDelivery().unregisterTokens();
    expect(second).toEqual({ ok: true, tokens: [] });
  });

  it('reports a failed android_ongoing unregister and keeps the token for retry', async () => {
    platformMock.OS = 'android';
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-1'));
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalled();
    });

    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(new Error('network'));
    const result = await getGlanceableDelivery().unregisterTokens();
    expect(result).toEqual({ ok: false, tokens: ['android-token-1'] });

    // The failed unregister kept the token: a following unregister still
    // targets the same token.
    const retry = await getGlanceableDelivery().unregisterTokens();
    expect(retry).toEqual({ ok: true, tokens: ['android-token-1'] });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenLastCalledWith({
      registrations: [{ id: 'reg:android-token-1:', updatedAt: '1' }],
    });
  });

  it('sends no unregister while signed out, then sends each kept token once', async () => {
    const rows = trackRemoteTokens();
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await vi.waitFor(() => {
      expect(rows.has('token-1')).toBe(true);
    });

    // Sign-in teardown: the epoch moved and no token can authorize a delete.
    setSignOutActive(true);
    bumpAuthEpoch();
    writeSignedOutSnapshotAndEnd();
    expect(await getGlanceableDelivery().unregisterTokens()).toEqual({
      ok: false,
      tokens: ['token-1'],
    });
    await getGlanceableDelivery().unregisterTokens('activity');
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();

    // The next session publishes its token: the kept token unregisters once.
    setSignOutActive(false);
    holdAuthToken('access-2');
    expect(await getGlanceableDelivery().unregisterTokens()).toEqual({ ok: true, tokens: [] });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [{ id: 'reg:token-1:', updatedAt: '1' }],
    });
    expect(rows.size).toBe(0);
  });

  it('does not retry an unregister after the server refused the session with 401', async () => {
    const rows = trackRemoteTokens();
    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await vi.waitFor(() => {
      expect(rows.has('token-1')).toBe(true);
    });
    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(
      Object.assign(new Error('User not authenticated'), {
        data: { code: 'UNAUTHORIZED', httpStatus: 401, authRequired: true },
      })
    );

    expect(await getGlanceableDelivery().unregisterTokens()).toEqual({
      ok: false,
      tokens: ['token-1'],
    });
    await getGlanceableDelivery().unregisterTokens();
    await getGlanceableDelivery().unregisterTokens('activity');
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);

    // A refresh publishes a new access token: the kept token unregisters with it.
    holdAuthToken('access-2');
    expect(await getGlanceableDelivery().unregisterTokens()).toEqual({ ok: true, tokens: [] });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(2);
    expect(rows.size).toBe(0);
  });

  it('blocks a late register and does not unregister the token it recorded while in flight', async () => {
    platformMock.OS = 'android';
    const tokenResolver: { resolve: ((value: string | null) => void) | null } = {
      resolve: null,
    };
    let tokenLookupCalled = false;
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    const deferredToken = (): Promise<string | null> =>
      new Promise<string | null>(resolve => {
        tokenLookupCalled = true;
        tokenResolver.resolve = resolve;
      });
    _setGetDevicePushTokenForTests(deferredToken);

    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await vi.waitFor(() => {
      expect(tokenLookupCalled).toBe(true);
    });

    // Unregister while the register is still in flight at the token lookup:
    // the unregister snapshots the (empty) recorded token and does not await
    // the in-flight register.
    const result = await getGlanceableDelivery().unregisterTokens();
    tokenResolver.resolve?.('android-token-1');
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(result).toEqual({ ok: true, tokens: [] });
    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });

  it("keeps a later start's row when a register is in flight during unregister", async () => {
    platformMock.OS = 'android';
    const firstResolver: { resolve: ((value: string | null) => void) | null } = {
      resolve: null,
    };
    let firstLookupCalled = false;
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    const deferredFirst = (): Promise<string | null> =>
      new Promise<string | null>(resolve => {
        firstLookupCalled = true;
        firstResolver.resolve = resolve;
      });
    _setGetDevicePushTokenForTests(deferredFirst);

    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await vi.waitFor(() => {
      expect(firstLookupCalled).toBe(true);
    });

    // End while the first register is still in flight at the token lookup.
    const unregisterPromise = getGlanceableDelivery().unregisterTokens();

    // Immediate restart: a second register records and registers its token
    // while the unregister is still settling.
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-2'));
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledWith({
        token: 'android-token-2',
        kind: 'android_ongoing',
        platform: 'android',
        organizationId: 'org-1',
      });
    });

    // Let the first register's stalled lookup finish; it must abort and must
    // not delete the second register's row.
    firstResolver.resolve?.('android-token-1');
    const unregisterResult = await unregisterPromise;

    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(unregisterResult).toEqual({ ok: true, tokens: [] });
  });

  it("keeps a later start's row for the same device token (end-then-restart)", async () => {
    platformMock.OS = 'android';
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-1'));

    // First start registers the device token.
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);
    });

    // End: hold the server delete in flight.
    const deleteGateState = { release: undefined as ((value: unknown) => void) | undefined };
    const deleteGate = new Promise(resolve => {
      deleteGateState.release = resolve;
    });
    // eslint-disable-next-line promise-function-async -- controllable promise for the race test
    trpcMock.unregisterActivityToken.mutate.mockImplementationOnce(() => deleteGate);
    const unregisterPromise = getGlanceableDelivery().unregisterTokens();

    // Immediate restart with the same device token while the delete is in flight.
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    // The re-register is serialized behind the in-flight delete, so it has not
    // run yet.
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

    // Release the delete; the serialized re-register then runs and wins.
    deleteGateState.release?.({ success: true });
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(2);
    });

    const result = await unregisterPromise;
    expect(result).toEqual({ ok: true, tokens: ['android-token-1'] });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);

    // The final state is re-registered: a later unregister targets the token.
    const final = await getGlanceableDelivery().unregisterTokens();
    expect(final).toEqual({ ok: true, tokens: ['android-token-1'] });
  });

  it('does not register iOS tokens while a pending activity unregister is still recorded', async () => {
    logoutMock.hasPendingActivityUnregister.mockResolvedValue(true);

    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');

    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(logoutMock.attemptLogoutReconciliation).toHaveBeenCalledWith('u1');
    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('does not register the Android token while a pending activity unregister is still recorded', async () => {
    platformMock.OS = 'android';
    // eslint-disable-next-line promise-function-async, prefer-await-to-then -- tension between lint rules
    _setGetDevicePushTokenForTests(() => Promise.resolve('android-token-1'));
    logoutMock.hasPendingActivityUnregister.mockResolvedValue(true);

    getGlanceableDelivery().registerTokens(snapshot(), null, 'u1');
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('keeps both stable iOS tokens in the new org after the old deletes settle', async () => {
    const rows = trackRemoteTokens();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'stable-start' });
    activityMock.getPushToken.mockResolvedValue('stable-activity');
    getGlanceableDelivery().registerTokens(snapshot(), 'old-org', 'u1');
    await vi.waitFor(() => {
      expect(rows).toEqual(
        new Map([
          ['stable-start', 'old-org'],
          ['stable-activity', 'old-org'],
        ])
      );
    });

    const deleteGate = Promise.withResolvers<undefined>();
    trpcMock.unregisterActivityToken.mutate.mockImplementation(
      async (input: { token?: string; registrations?: { id: string }[] }) => {
        await deleteGate.promise;
        for (const token of unregisteredTokens(input)) {
          rows.delete(token);
        }
        return { success: true };
      }
    );
    const cleanup = getGlanceableDelivery().unregisterTokens();
    getGlanceableDelivery().registerTokens(snapshot(), 'new-org', 'u1');
    await flushRegistration();
    const rowsBeforeDelete = new Map(rows);

    deleteGate.resolve(undefined);
    await cleanup;
    await flushRegistration();

    expect(rowsBeforeDelete).toEqual(
      new Map([
        ['stable-start', 'old-org'],
        ['stable-activity', 'old-org'],
      ])
    );
    expect(rows).toEqual(
      new Map([
        ['stable-start', 'new-org'],
        ['stable-activity', 'new-org'],
      ])
    );
  });

  it.each(['ios', 'android'])(
    'cancels a queued %s registration when a later end supersedes it',
    async platform => {
      platformMock.OS = platform;
      const rows = trackRemoteTokens();
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'stable-token' });
      activityMock.getPushToken.mockResolvedValue(null);
      _setGetDevicePushTokenForTests(async () => {
        await Promise.resolve(undefined);
        return 'stable-token';
      });
      getGlanceableDelivery().registerTokens(snapshot(), 'old-org', 'u1');
      await vi.waitFor(() => {
        expect(rows.get('stable-token')).toBe('old-org');
      });

      const firstDelete = Promise.withResolvers<undefined>();
      const lastDelete = Promise.withResolvers<undefined>();
      trpcMock.unregisterActivityToken.mutate
        .mockImplementationOnce(async () => {
          await firstDelete.promise;
          rows.delete('stable-token');
          return { success: true };
        })
        .mockImplementationOnce(async () => {
          await lastDelete.promise;
          rows.delete('stable-token');
          return { success: true };
        });

      const firstEnd = getGlanceableDelivery().unregisterTokens();
      getGlanceableDelivery().registerTokens(snapshot(), 'stale-org', 'u1');
      await flushRegistration();
      const lastEnd = getGlanceableDelivery().unregisterTokens();
      firstDelete.resolve(undefined);
      await firstEnd;
      await flushRegistration();
      const rowsBeforeLastDelete = new Map(rows);
      lastDelete.resolve(undefined);
      await lastEnd;

      expect(rowsBeforeLastDelete.size).toBe(0);
      expect(rows.size).toBe(0);
    }
  );

  it.each(['reconciliation', 'token lookup'])(
    'cancels iOS registration paused at %s after a later end',
    async phase => {
      const rows = trackRemoteTokens();
      const gate = Promise.withResolvers<undefined>();
      let paused = false;
      if (phase === 'reconciliation') {
        logoutMock.awaitLogoutReconciliationSettled.mockImplementationOnce(async () => {
          paused = true;
          await gate.promise;
        });
      } else {
        activityMock.getPushToken.mockImplementationOnce(async () => {
          paused = true;
          await gate.promise;
          return 'late-token';
        });
      }
      getGlanceableDelivery().registerTokens(snapshot(), 'old-org', 'u1');
      await vi.waitFor(() => {
        expect(paused).toBe(true);
      });

      await getGlanceableDelivery().unregisterTokens();
      gate.resolve(undefined);
      await flushRegistration();

      expect(rows.size).toBe(0);
    }
  );

  it.each(['ios', 'android'])(
    'allows %s registration for a new known account despite an old account cleanup',
    async platform => {
      platformMock.OS = platform;
      const rows = trackRemoteTokens();
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'stable-token' });
      activityMock.getPushToken.mockResolvedValue(null);
      _setGetDevicePushTokenForTests(async () => {
        await Promise.resolve(undefined);
        return 'stable-token';
      });
      logoutMock.attemptLogoutReconciliation.mockResolvedValue({ kind: 'spacing-skipped' });
      logoutMock.hasPendingActivityUnregister.mockImplementation(
        async (currentUser: string | null) => {
          await Promise.resolve(undefined);
          return currentUser !== 'u2';
        }
      );

      getGlanceableDelivery().registerTokens(snapshot(), 'old-org', 'u1');
      await flushRegistration();
      expect(rows.size).toBe(0);

      getGlanceableDelivery().registerTokens(snapshot(), 'new-org', 'u2');
      await flushRegistration();

      expect(rows).toEqual(new Map([['stable-token', 'new-org']]));
    }
  );

  it.each(['ios', 'android'])(
    'registers an initially idle %s scope without observing an activity',
    async platform => {
      platformMock.OS = platform;
      const rows = trackRemoteTokens();
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
      _setGetDevicePushTokenForTests(async () => {
        await Promise.resolve();
        return 'scope-token';
      });
      const publisher = new GlanceablePublisher({ sinks: [], now: () => NOW });

      publisher.handleSessions([{ status: 'idle' }], { organizationId: 'org-1', userId: 'u1' });
      await flushRegistration();
      publisher.dispose();

      expect(rows).toEqual(new Map([['scope-token', 'org-1']]));
      expect(activityMock.listeners.size).toBe(0);
    }
  );

  it.each(['ios', 'android'])(
    'keeps %s scope delivery after an ordinary activity end',
    async platform => {
      platformMock.OS = platform;
      const rows = trackRemoteTokens();
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
      _setGetDevicePushTokenForTests(async () => {
        await Promise.resolve();
        return 'scope-token';
      });
      getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
      await flushRegistration();

      await getGlanceableDelivery().unregisterTokens('activity');
      expect(rows).toEqual(new Map([['scope-token', 'org-1']]));

      // Background delivery can still find the scope after the visible surface ends.
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'late-scope-token' });
      await flushRegistration();
      expect(rows.get(platform === 'ios' ? 'late-scope-token' : 'scope-token')).toBe('org-1');
      await getGlanceableDelivery().unregisterTokens();
      expect(rows.size).toBe(0);
    }
  );

  it('registers late and rotated iOS tokens and removes every recorded version on scope cleanup', async () => {
    const rows = trackRemoteTokens();
    activityMock.getPushToken.mockResolvedValue(null);
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();
    expect(rows.size).toBe(0);

    for (const suffix of ['first', 'rotated']) {
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: `start-${suffix}` });
      emitActivityToken(`activity-${suffix}`);
      // eslint-disable-next-line no-await-in-loop -- each rotation must settle before the next native event
      await flushRegistration();
      expect(rows.get(`start-${suffix}`)).toBe('org-1');
      expect(rows.get(`activity-${suffix}`)).toBe('org-1');
    }

    await getGlanceableDelivery().unregisterTokens();
    expect(rows.size).toBe(0);
    expect(activityMock.listeners.size).toBe(0);
  });

  it('holds late token events behind pending cleanup and registers them after it clears', async () => {
    const rows = trackRemoteTokens();
    logoutMock.hasPendingActivityUnregister.mockResolvedValue(true);
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    emitActivityToken('activity-token');
    await flushRegistration();
    expect(rows.size).toBe(0);

    logoutMock.hasPendingActivityUnregister.mockResolvedValue(false);
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    emitActivityToken('activity-token');
    await flushRegistration();
    expect(rows).toEqual(
      new Map([
        ['scope-token', 'org-1'],
        ['activity-token', 'org-1'],
      ])
    );
  });

  it('cleans up an uncertain upsert even after its token rotates', async () => {
    const rows = trackRemoteTokens();
    trpcMock.registerActivityToken.mutate.mockImplementationOnce(
      async (input: { token: string; organizationId: string | null }) => {
        await Promise.resolve();
        rows.set(input.token, input.organizationId);
        throw new Error('registration response lost');
      }
    );
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();
    emitActivityToken('rotated-token');
    await flushRegistration();
    expect(rows.get('rotated-token')).toBe('org-1');

    await getGlanceableDelivery().unregisterTokens();
    expect(rows.size).toBe(0);
  });

  it('does not overwrite a token event with an older initial token read', async () => {
    const rows = trackRemoteTokens();
    const initialToken = Promise.withResolvers<string | null>();
    activityMock.getPushToken.mockReturnValueOnce(initialToken.promise);
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');

    emitActivityToken('current-token');
    await flushRegistration();
    initialToken.resolve('outdated-token');
    await flushRegistration();

    expect(rows).toEqual(new Map([['current-token', 'org-1']]));
  });

  it('replaces the activity listener and rejects delayed events from the ended activity', async () => {
    const rows = trackRemoteTokens();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();
    const oldListener = [...activityMock.listeners][0];
    const replacement = {
      getPushToken: async () => {
        await Promise.resolve();
        return 'replacement-token';
      },
      addPushTokenListener: () => ({ remove: () => undefined }),
    };

    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1', replacement);
    oldListener?.({ activityId: 'old-activity', pushToken: 'stale-event-token' });
    await flushRegistration();

    expect(rows).toEqual(
      new Map([
        ['scope-token', 'org-1'],
        ['replacement-token', 'org-1'],
      ])
    );
    expect(activityMock.listeners.size).toBe(0);
  });

  it('fences old scope listeners while cleanup waits and after a replacement scope registers', async () => {
    const rows = trackRemoteTokens();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    getGlanceableDelivery().registerTokens(snapshot(), 'old-org', 'u1');
    await flushRegistration();
    const oldStartListener = expoWidgetsMock.pushToStartListener;
    const oldActivityListener = [...activityMock.listeners][0];
    const deleting = Promise.withResolvers<undefined>();
    const deleteGate = Promise.withResolvers<undefined>();
    trpcMock.unregisterActivityToken.mutate.mockImplementationOnce(
      async (input: { token?: string; registrations?: { id: string }[] }) => {
        deleting.resolve(undefined);
        await deleteGate.promise;
        for (const token of unregisteredTokens(input)) {
          rows.delete(token);
        }
        return { success: true };
      }
    );

    const cleanup = getGlanceableDelivery().unregisterTokens();
    await deleting.promise;
    oldStartListener?.({ activityPushToStartToken: 'stale-start-during-cleanup' });
    oldActivityListener?.({
      activityId: 'old-activity',
      pushToken: 'stale-activity-during-cleanup',
    });
    getGlanceableDelivery().registerTokens(snapshot(), 'new-org', 'u1');
    deleteGate.resolve(undefined);
    await cleanup;
    await flushRegistration();
    oldStartListener?.({ activityPushToStartToken: 'stale-start-after-cleanup' });
    oldActivityListener?.({
      activityId: 'old-activity',
      pushToken: 'stale-activity-after-cleanup',
    });
    await flushRegistration();

    expect(rows).toEqual(
      new Map([
        ['scope-token', 'new-org'],
        ['token-1', 'new-org'],
      ])
    );
    expect(expoWidgetsMock.listeners.size).toBe(1);
    expect(activityMock.listeners.size).toBe(1);
  });

  it.each(['signed_out', 'privacy'] as const)(
    'invalidates listeners and the publisher on %s without losing cleanup',
    async status => {
      const rows = trackRemoteTokens();
      expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
      getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
      await flushRegistration();
      const oldStartListener = expoWidgetsMock.pushToStartListener;
      const oldActivityListener = [...activityMock.listeners][0];
      const publisher = new GlanceablePublisher({
        sinks: [],
        terminalBlankEpoch: getTerminalBlankEpoch,
      });

      if (status === 'signed_out') {
        writeSignedOutSnapshotAndEnd();
      } else {
        writePrivacySnapshotAndEnd();
      }
      oldStartListener?.({ activityPushToStartToken: 'late-start' });
      oldActivityListener?.({ activityId: 'old-activity', pushToken: 'late-activity' });
      publisher.handleSessions([{ status: 'busy' }], { organizationId: 'org-1', userId: 'u1' });
      await flushRegistration();
      publisher.dispose();

      expect(rows.size).toBe(0);
      expect(activityMock.listeners.size).toBe(0);
    }
  );

  it('rejects token events when the authentication epoch changes', async () => {
    const rows = trackRemoteTokens();
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();

    bumpAuthEpoch();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'wrong-auth-start' });
    emitActivityToken('wrong-auth-activity');
    await flushRegistration();

    expect(rows).toEqual(new Map([['token-1', 'org-1']]));
  });

  it('does not re-register the push-to-start subscription while the switch is off', async () => {
    const rows = trackRemoteTokens();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    getGlanceableDelivery().registerScopeTokens('org-1', 'u1');
    await flushRegistration();
    expect(rows).toEqual(new Map([['scope-token', 'org-1']]));

    // The switch going off retires the subscription, exactly as the iOS
    // register does alongside `endImmediate`.
    setLiveActivityEnabledValue(false);
    await getGlanceableDelivery().unregisterTokens('scope');
    expect(rows.size).toBe(0);

    // A later cache success must not hand the server a remote start again.
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    getGlanceableDelivery().registerScopeTokens('org-1', 'u1');
    await flushRegistration();
    expect(rows.size).toBe(0);

    // Switching back on restores it on the next scope refresh.
    setLiveActivityEnabledValue(true);
    getGlanceableDelivery().registerScopeTokens('org-1', 'u1');
    await flushRegistration();
    expect(rows).toEqual(new Map([['scope-token', 'org-1']]));
  });

  it('hands the server no push-to-start token before notification permission is granted', async () => {
    // A remote start raises iOS's "Allow Live Activities?" prompt just like a
    // local one, so the token waits for the user's notification opt-in.
    setNotificationPermissionGrantedValue(false);
    const rows = trackRemoteTokens();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    getGlanceableDelivery().registerScopeTokens('org-1', 'u1');
    await flushRegistration();
    expect(rows.size).toBe(0);

    setNotificationPermissionGrantedValue(true);
    getGlanceableDelivery().registerScopeTokens('org-1', 'u1');
    await flushRegistration();
    expect(rows).toEqual(new Map([['scope-token', 'org-1']]));
  });

  it('waits for an in-flight activity upsert before removing only activity tokens', async () => {
    const rows = trackRemoteTokens();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    getGlanceableDelivery().registerScopeTokens('org-1', 'u1');
    await flushRegistration();
    const registering = Promise.withResolvers<undefined>();
    const registerGate = Promise.withResolvers<undefined>();
    trpcMock.registerActivityToken.mutate.mockImplementationOnce(
      async (input: { token: string; organizationId: string | null }) => {
        registering.resolve(undefined);
        await registerGate.promise;
        rows.set(input.token, input.organizationId);
        return { success: true };
      }
    );
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await registering.promise;

    const ending = getGlanceableDelivery().unregisterTokens('activity');
    registerGate.resolve(undefined);
    await ending;

    expect(rows).toEqual(new Map([['scope-token', 'org-1']]));
  });

  it('retains every retired activity token in a failed batch without deleting the scope', async () => {
    const rows = trackRemoteTokens();
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'scope-token' });
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();
    emitActivityToken('rotated-activity');
    await flushRegistration();
    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(new Error('network'));

    const result = await getGlanceableDelivery().unregisterTokens('activity');

    expect(result).toEqual({ ok: false, tokens: ['token-1', 'rotated-activity'] });
    expect(rows).toEqual(
      new Map([
        ['scope-token', 'org-1'],
        ['token-1', 'org-1'],
        ['rotated-activity', 'org-1'],
      ])
    );
    await getGlanceableDelivery().unregisterTokens();
    expect(rows.size).toBe(0);
  });

  it('discovers a cold activity without a scope registration and retains a failed token after native end', async () => {
    const rows = trackRemoteTokens();
    rows.set('scope-token', 'org-1');
    rows.set('token-1', 'org-1');
    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(new Error('network'));

    expect(await getGlanceableDelivery().unregisterTokens('activity')).toEqual({
      ok: false,
      tokens: ['token-1'],
    });
    expect(rows).toEqual(
      new Map([
        ['scope-token', 'org-1'],
        ['token-1', 'org-1'],
      ])
    );

    activityMock.getPushToken.mockResolvedValue(null);
    expect(await getGlanceableDelivery().unregisterTokens('activity')).toEqual({
      ok: true,
      tokens: [],
    });
    expect(rows).toEqual(new Map([['scope-token', 'org-1']]));
  });

  it('retains every iOS token in a failed unregister batch', async () => {
    expoWidgetsMock.pushToStartListener?.({ activityPushToStartToken: 'ptt-token' });
    activityMock.getPushToken.mockResolvedValue('activity-token-1');
    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(new Error('network'));

    const result = await getGlanceableDelivery().unregisterTokens();

    expect(result).toEqual({
      ok: false,
      tokens: ['ptt-token', 'activity-token-1'],
    });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [
        { id: 'reg:ptt-token:', updatedAt: '1' },
        { id: 'reg:activity-token-1:', updatedAt: '1' },
      ],
    });
  });

  it('coalesces concurrent snapshot activity reads and registrations', async () => {
    const rows = trackRemoteTokens();
    const initialRead = Promise.withResolvers<string | null>();
    activityMock.getPushToken.mockReturnValueOnce(initialRead.promise);
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');

    expect(activityMock.getPushToken).toHaveBeenCalledTimes(1);
    initialRead.resolve('token-1');
    await flushRegistration();

    expect(activityMock.getPushToken).toHaveBeenCalledTimes(1);
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(rows).toEqual(new Map([['token-1', 'org-1']]));
  });

  it('backs off repeated failed activity registrations until the retry deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    activityMock.getPushToken.mockResolvedValue('token-1');
    trpcMock.registerActivityToken.mutate.mockRejectedValue(new Error('offline'));
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();

    expect(activityMock.getPushToken).toHaveBeenCalledTimes(1);
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 3; index += 1) {
      getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    }
    await flushRegistration();
    expect(activityMock.getPushToken).toHaveBeenCalledTimes(1);
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(ACTIVITY_RETRY_BASE_DELAY_MS - 1);
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(2);
  });

  it('rechecks a cleanup-blocked activity token on a later native event', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const rows = trackRemoteTokens();
    logoutMock.hasPendingActivityUnregister.mockResolvedValue(true);
    activityMock.getPushToken.mockResolvedValue('token-1');
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();

    expect(activityMock.getPushToken).toHaveBeenCalledTimes(1);
    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();

    logoutMock.hasPendingActivityUnregister.mockResolvedValue(false);
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await flushRegistration();
    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();

    emitActivityToken('token-1');
    await flushRegistration();
    expect(activityMock.getPushToken).toHaveBeenCalledTimes(1);
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(rows).toEqual(new Map([['token-1', 'org-1']]));
  });

  it('registers a rotated activity token after an in-flight upsert settles', async () => {
    const rows = trackRemoteTokens();
    const gate = Promise.withResolvers<undefined>();
    trpcMock.registerActivityToken.mutate.mockImplementationOnce(
      async (input: { token: string; organizationId: string | null }) => {
        await gate.promise;
        rows.set(input.token, input.organizationId);
        return { success: true };
      }
    );
    activityMock.getPushToken.mockResolvedValue('token-1');
    getGlanceableDelivery().registerTokens(snapshot(), 'org-1', 'u1');
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);
    });

    emitActivityToken('rotated-token');
    await flushRegistration();
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    await vi.waitFor(() => {
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(2);
    });
    expect(rows).toEqual(
      new Map([
        ['token-1', 'org-1'],
        ['rotated-token', 'org-1'],
      ])
    );
  });
});

/** Drain the token FIFO and the cleanup it chains. */
async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- one microtask per step
    await Promise.resolve();
  }
}

describe('delivery session card tokens', () => {
  afterEach(() => {
    _setDevicePushTokenReaderForTests(null);
  });
  const SCOPE = { sessionId: 'session-1', organizationId: 'org-1', userId: 'user-1' };

  /** A session card whose token events the test fires by hand. */
  function sessionCard(initialToken: string | null) {
    const listeners = new Set<(event: { activityId: string; pushToken: string }) => void>();
    return {
      getPushToken: vi.fn().mockResolvedValue(initialToken),
      addPushTokenListener: vi.fn(
        (listener: (event: { activityId: string; pushToken: string }) => void) => {
          listeners.add(listener);
          return { remove: () => listeners.delete(listener) };
        }
      ),
      rotate(pushToken: string) {
        for (const listener of listeners) {
          listener({ activityId: 'session-activity-1', pushToken });
        }
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authToken.reads = 0;
    platformMock.OS = 'ios';
    _resetDeliveryRegistrationForTests();
    sessionCardsMock.instances = [];
    trpcMock.registerActivityToken.mutate.mockResolvedValue({ success: true });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: true });
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
      async ({ activityTokens }: { activityTokens: string[] }) => {
        await Promise.resolve();
        return {
          expo: null,
          activity: activityTokens.flatMap(token => {
            const registered = trpcMock.registerActivityToken.mutate.mock.calls
              .map(([input]) => input as { token: string; sessionId?: string })
              .filter(input => input.token === token);
            if (registered.length === 0) {
              return [{ id: `reg:${token}:`, updatedAt: '1', token, sessionId: null }];
            }
            return registered.map(input => ({
              id: `reg:${token}:${input.sessionId ?? ''}`,
              updatedAt: '1',
              token,
              sessionId: input.sessionId ?? null,
            }));
          }),
        };
      }
    );
    logoutMock.attemptLogoutReconciliation.mockResolvedValue({ kind: 'no-tombstone' });
    logoutMock.awaitLogoutReconciliationSettled.mockResolvedValue(undefined);
    logoutMock.hasPendingActivityUnregister.mockResolvedValue(false);
    setSignOutActive(false);
    setActiveAccountUserId(null);
    holdAuthToken('access-1');
  });

  it('deletes the previous token once the rotated one is registered', async () => {
    const card = sessionCard('session-token-a');
    registerSessionActivityToken('session-activity-1', card, SCOPE);
    await settle();
    card.rotate('session-token-b');
    await settle();

    expect(trpcMock.registerActivityToken.mutate.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({
        token: 'session-token-a',
        kind: 'ios_session_activity',
        sessionId: 'session-1',
      }),
      expect.objectContaining({
        token: 'session-token-b',
        kind: 'ios_session_activity',
        sessionId: 'session-1',
      }),
    ]);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [{ id: 'reg:session-token-a:session-1', updatedAt: '1' }],
    });
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalledWith({
      registrations: [{ id: 'reg:session-token-b:', updatedAt: '1' }],
    });
  });

  it('reuses the observed registration when a session card token is unregistered', async () => {
    trpcMock.registerActivityToken.mutate.mockResolvedValueOnce({
      success: true,
      registration: { id: 'reg:session-token-observed:session-1', updatedAt: '7' },
    });
    const card = sessionCard('session-token-observed');
    registerSessionActivityToken('session-activity-1', card, SCOPE);
    await settle();
    trpcMock.lookupDeliveryRegistrations.query.mockClear();

    const result = await getGlanceableDelivery().unregisterTokens(
      'session',
      Promise.resolve('session-token-observed')
    );

    expect(result).toEqual({ ok: true, tokens: [] });
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [{ id: 'reg:session-token-observed:session-1', updatedAt: '7' }],
    });
  });

  it('batches session card token cleanup while reusing observed registrations', async () => {
    trpcMock.registerActivityToken.mutate.mockResolvedValueOnce({
      success: true,
      registration: { id: 'reg:session-token-observed:session-1', updatedAt: '7' },
    });
    const card = sessionCard('session-token-observed');
    registerSessionActivityToken('session-activity-1', card, SCOPE);
    await settle();
    trpcMock.lookupDeliveryRegistrations.query.mockClear();
    trpcMock.unregisterActivityToken.mutate.mockClear();

    const result = await unregisterSessionActivityToken([
      Promise.resolve('session-token-observed'),
      Promise.resolve('session-token-lookup'),
    ]);

    expect(result).toEqual({ ok: true, tokens: [] });
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledTimes(1);
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledWith({
      activityTokens: ['session-token-lookup'],
    });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [
        { id: 'reg:session-token-observed:session-1', updatedAt: '7' },
        { id: 'reg:session-token-lookup:', updatedAt: '1' },
      ],
    });
  });

  it('starts distinct session card registrations concurrently', async () => {
    const pending: (() => void)[] = [];
    trpcMock.registerActivityToken.mutate.mockImplementation(
      () =>
        new Promise(resolve => {
          pending.push(() => {
            resolve({ success: true });
          });
        })
    );
    try {
      registerSessionActivityToken('session-activity-1', sessionCard('token-1'), SCOPE);
      registerSessionActivityToken('session-activity-2', sessionCard('token-2'), SCOPE);
      await settle();

      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(2);
    } finally {
      for (let index = 0; index < 2; index += 1) {
        for (const resolve of pending.splice(0)) {
          resolve();
        }
        // eslint-disable-next-line no-await-in-loop -- let queued mutations settle between drains
        await settle();
      }
    }
  });

  it('keeps token rotations for one card in FIFO order', async () => {
    const card = sessionCard('session-token-a');
    const pending: (() => void)[] = [];
    trpcMock.registerActivityToken.mutate.mockImplementation(
      () =>
        new Promise(resolve => {
          pending.push(() => {
            resolve({ success: true });
          });
        })
    );
    try {
      registerSessionActivityToken('session-activity-1', card, SCOPE);
      await settle();
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

      card.rotate('session-token-b');
      await settle();
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

      pending.shift()?.();
      await settle();
      expect(trpcMock.registerActivityToken.mutate.mock.calls.map(([input]) => input)).toEqual([
        expect.objectContaining({ token: 'session-token-a' }),
        expect.objectContaining({ token: 'session-token-b' }),
      ]);

      for (const resolve of pending.splice(0)) {
        resolve();
      }
      await settle();
      expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
        registrations: [{ id: 'reg:session-token-a:session-1', updatedAt: '1' }],
      });
    } finally {
      for (const resolve of pending.splice(0)) {
        resolve();
      }
    }
  });

  it('keeps an unkeyed session delete behind an in-flight card registration', async () => {
    const pending: (() => void)[] = [];
    trpcMock.registerActivityToken.mutate.mockImplementation(
      () =>
        new Promise(resolve => {
          pending.push(() => {
            resolve({ success: true });
          });
        })
    );
    try {
      registerSessionActivityToken('session-activity-1', sessionCard('session-token-a'), SCOPE);
      await settle();
      expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

      const unregister = unregisterSessionActivityToken(Promise.resolve('session-token-a'));
      await settle();
      expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();

      for (const resolve of pending.splice(0)) {
        resolve();
      }
      await unregister;
      expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalled();
    } finally {
      for (const resolve of pending.splice(0)) {
        resolve();
      }
    }
  });

  it('scope cleanup deletes every session card token, the cards a previous process started included', async () => {
    const card = sessionCard('session-token-observed');
    registerSessionActivityToken('session-activity-1', card, SCOPE);
    await settle();
    sessionCardsMock.instances = [
      { getPushToken: vi.fn().mockResolvedValue('session-token-native') },
    ];

    const result = await getGlanceableDelivery().unregisterTokens('scope');

    expect(result.ok).toBe(true);
    const deleted = trpcMock.unregisterActivityToken.mutate.mock.calls.flatMap(([input]) =>
      unregisteredTokens(input as { registrations?: { id: string }[] })
    );
    expect(deleted).toEqual(
      expect.arrayContaining(['session-token-observed', 'session-token-native'])
    );
  });

  it('scope cleanup clears pending Android session follows so retry does not re-register them', async () => {
    platformMock.OS = 'android';
    _setDevicePushTokenReaderForTests(() => Promise.resolve('android-session-token'));
    setAndroidSessionScope({ userId: 'user-1', organizationId: 'org-1' });
    trpcMock.registerActivityToken.mutate.mockRejectedValueOnce(new Error('offline'));
    await registerAndroidSessionToken(SCOPE);
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    const attempts = trpcMock.registerActivityToken.mutate.mock.calls.length;

    await getGlanceableDelivery().unregisterTokens('scope');
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);

    await retryAndroidSessionTokens();
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(attempts);
  });

  it('scope cleanup lets a later Android session follow upsert again with the same device token', async () => {
    platformMock.OS = 'android';
    _setDevicePushTokenReaderForTests(() => Promise.resolve('android-session-token'));
    setAndroidSessionScope({ userId: 'user-1', organizationId: 'org-1' });
    await registerAndroidSessionToken(SCOPE);
    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(1);

    await getGlanceableDelivery().unregisterTokens('scope');
    setAndroidSessionScope({ userId: 'user-1', organizationId: 'org-1' });
    await registerAndroidSessionToken(SCOPE);

    expect(trpcMock.registerActivityToken.mutate).toHaveBeenCalledTimes(2);
  });

  it('scope cleanup retires the Android scope so a stale follow does not register', async () => {
    platformMock.OS = 'android';
    _setDevicePushTokenReaderForTests(() => Promise.resolve('android-session-token'));
    setAndroidSessionScope({ userId: 'user-1', organizationId: 'org-1' });

    await getGlanceableDelivery().unregisterTokens('scope');
    await registerAndroidSessionToken(SCOPE);

    expect(trpcMock.registerActivityToken.mutate).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('retires a batch of non-session activity tokens without falling back to a live activity', async () => {
    activityMock.getPushToken.mockResolvedValue('live-activity-token');

    const result = await getGlanceableDelivery().unregisterTokens('activity', [
      Promise.resolve('batch-token-a'),
      Promise.resolve(undefined as unknown as string | null),
      Promise.resolve('batch-token-b'),
    ]);

    expect(result).toEqual({ ok: true, tokens: [] });
    expect(
      trpcMock.unregisterActivityToken.mutate.mock.calls.flatMap(([input]) =>
        unregisteredTokens(input as { registrations?: { id: string }[] })
      )
    ).toEqual(['batch-token-a', 'batch-token-b']);
  });

  it('a session cleanup deletes only its own token', async () => {
    sessionCardsMock.instances = [
      { getPushToken: vi.fn().mockResolvedValue('session-token-other') },
    ];

    await getGlanceableDelivery().unregisterTokens('session', Promise.resolve('session-token-own'));

    expect(
      trpcMock.unregisterActivityToken.mutate.mock.calls.flatMap(([input]) =>
        unregisteredTokens(input as { registrations?: { id: string }[] })
      )
    ).toEqual(['session-token-own']);
  });

  it('batches session card token cleanup into one auth read and one delete pass', async () => {
    const result = await unregisterSessionActivityToken([
      Promise.resolve('session-token-a'),
      Promise.reject(new Error('read failed')),
      Promise.resolve(null),
      Promise.resolve(''),
      Promise.resolve(undefined as unknown as string | null),
      Promise.resolve('session-token-b'),
      Promise.resolve('session-token-a'),
    ]);

    expect(result).toEqual({ ok: true, tokens: [] });
    expect(authToken.reads).toBe(1);
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledTimes(1);
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledWith({
      activityTokens: ['session-token-a', 'session-token-b'],
    });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(
      trpcMock.unregisterActivityToken.mutate.mock.calls.flatMap(([input]) =>
        unregisteredTokens(input as { registrations?: { id: string }[] })
      )
    ).toEqual(['session-token-a', 'session-token-b']);
  });

  it('skips auth and remote traffic when a batch yields no tokens', async () => {
    const result = await unregisterSessionActivityToken([
      Promise.reject(new Error('read failed')),
      Promise.resolve(null),
      Promise.resolve(''),
    ]);

    expect(result).toEqual({ ok: true, tokens: [] });
    expect(authToken.reads).toBe(0);
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('returns every unique failed batch token once when auth is unavailable', async () => {
    authToken.current = null;

    const result = await unregisterSessionActivityToken([
      Promise.resolve('session-token-a'),
      Promise.resolve('session-token-b'),
      Promise.resolve('session-token-a'),
      Promise.resolve(''),
    ]);

    expect(result).toEqual({ ok: false, tokens: ['session-token-a', 'session-token-b'] });
    expect(authToken.reads).toBe(1);
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('returns every unique failed batch token once when the delete fails', async () => {
    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(new Error('offline'));

    const result = await unregisterSessionActivityToken([
      Promise.resolve('session-token-a'),
      Promise.resolve('session-token-b'),
      Promise.resolve('session-token-a'),
    ]);

    expect(result).toEqual({ ok: false, tokens: ['session-token-a', 'session-token-b'] });
    expect(authToken.reads).toBe(1);
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledTimes(1);
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
  });

  it('fences a queued session teardown when the auth epoch moves', async () => {
    setActiveAccountUserId('u-a');
    await setActiveUserId('u-a');
    const registering = Promise.withResolvers<undefined>();
    const releaseRegister = Promise.withResolvers<undefined>();
    trpcMock.registerActivityToken.mutate.mockImplementationOnce(async () => {
      registering.resolve(undefined);
      await releaseRegister.promise;
      return { success: true };
    });
    registerSessionActivityToken('session-activity-1', sessionCard('session-token-a'), SCOPE);
    await registering.promise;
    const authReadsBefore = authToken.reads;

    const teardown = getGlanceableDelivery().unregisterTokens(
      'session',
      Promise.resolve('queued-session-token')
    );
    bumpAuthEpoch();
    setActiveAccountUserId('u-b');
    await setActiveUserId('u-b');
    holdAuthToken('access-b');
    releaseRegister.resolve(undefined);

    await expect(teardown).resolves.toEqual({
      ok: false,
      tokens: ['queued-session-token'],
    });
    expect(authToken.reads).toBe(authReadsBefore);
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });
});
