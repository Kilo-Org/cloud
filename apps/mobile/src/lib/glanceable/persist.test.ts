/* eslint-disable max-lines -- one cohesive mirror suite: read fencing, write ordering, and the scope gate the mirror feeds */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGlanceableSnapshot,
  buildOpaqueScopeKey,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { emptyHomeWidgetDetails } from '@kilocode/app-shared/home-widget';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { setProtectedDataAvailable } from '@/lib/protected-data';
import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import {
  _flushHomeWidgetMirrorForTests,
  clearHomeWidgetData,
  getHomeWidgetDataVersion,
  getLastHomeWidgetData,
  rememberHomeWidgetData,
  restoreHomeWidgetData,
  setHomeWidgetDetails,
  subscribeHomeWidgetData,
} from './home-widget-data';
import {
  _flushGlanceableMirrorForTests,
  _resetGlanceablePersistForTests,
  _setGlanceableRestoreUnavailableForTests,
  _setLastGlanceableSnapshotForTests,
  _setSecureStoreForTests,
  adoptGlanceableScopeKey,
  getGlanceableSnapshotForSignedInScope,
  getLastGlanceableSnapshot,
  getLocalScopeKey,
  getRestoredSignedInScope,
  isGlanceableRestoreSettled,
  isGlanceableRestoreUnavailable,
  persistGlanceableSink,
  restorePersistedGlanceable,
  whenGlanceableRestoresSettle,
} from './persist';

const NOW = 1_750_000_000_000;
// What iOS answers while the keychain is closed: `errSecInteractionNotAllowed`.
const LOCKED_REFUSAL =
  "Calling the 'getValueWithKeyAsync' function has failed: User interaction is not allowed.";
const SNAPSHOT_KEY = 'glanceable-snapshot';
const SCOPE_KEY = 'glanceable-scope-key';
const HOME_WIDGET_DATA_KEY = 'home-widget-data';
const details = emptyHomeWidgetDetails();

const store = new Map<string, string>();

// Fake SecureStore surface backed by an in-memory Map, injected through the
// test-only setter so the durable mirror never loads the real native module.
// The defaults are re-installed per case: a case that holds a write open must
// not leak its implementation into the next one.
const defaultSetItem = async (key: string, value: string) => {
  store.set(key, value);
  await Promise.resolve();
};

const defaultGetItem = async (key: string): Promise<string | null> => {
  await Promise.resolve();
  return store.get(key) ?? null;
};

const secureStoreMock = {
  setItemAsync: vi.fn(defaultSetItem),
  getItemAsync: vi.fn(defaultGetItem),
};

function snapshotFor(sessions: { status: string }[]): GlanceableAgentsSnapshot {
  return buildGlanceableSnapshot({
    sessions,
    userId: 'u1',
    organizationId: null,
    now: NOW,
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let storedResolve: (() => void) | undefined = undefined;
  const promise = new Promise<void>(resolve => {
    storedResolve = resolve;
  });
  return {
    promise,
    resolve: () => {
      storedResolve?.();
    },
  };
}

/**
 * A JS restart: a fresh module instance with no in-memory state reads the
 * SecureStore the previous process wrote. The dynamic import is the point:
 * a static import would keep the instance the test already published through,
 * so only a re-import after `resetModules` starts from an empty module state.
 */
async function restartPersistModule() {
  vi.resetModules();
  const fresh = await import('./persist');
  fresh._setSecureStoreForTests(secureStoreMock);
  return fresh;
}

beforeEach(() => {
  _resetGlanceablePersistForTests();
  _setSecureStoreForTests(secureStoreMock);
  store.clear();
  // A keychain that has been unlocked since boot answers the probe, which is
  // what lets an absent record read as absent instead of unreadable.
  store.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  vi.clearAllMocks();
  secureStoreMock.setItemAsync.mockImplementation(defaultSetItem);
  secureStoreMock.getItemAsync.mockImplementation(defaultGetItem);
});

afterEach(async () => {
  // Let a queued mirror write land before the next case clears the map.
  await _flushGlanceableMirrorForTests();
  await _flushHomeWidgetMirrorForTests();
  _resetGlanceablePersistForTests();
  setProtectedDataAvailable(true);
  store.clear();
});

describe('restorePersistedGlanceable', () => {
  it('starts the snapshot, signed-in scope, and Home-widget reads concurrently', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stored, details }));

    const tracked = new Set([
      SNAPSHOT_KEY,
      ACTIVE_USER_ID_KEY,
      ORGANIZATION_STORAGE_KEY,
      HOME_WIDGET_DATA_KEY,
    ]);
    const started = new Set<string>();
    let releaseReads: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      releaseReads = resolve;
    });
    secureStoreMock.getItemAsync.mockImplementation(async (key: string) => {
      if (tracked.has(key)) {
        started.add(key);
        await gate;
      }
      return store.get(key) ?? null;
    });

    const restore = restorePersistedGlanceable();
    // Every independent read is issued before any of them can resolve.
    const startedBeforeRelease = [...started].sort();
    releaseReads();
    await restore;

    expect(startedBeforeRelease).toEqual([...tracked].sort());
    expect(getLastHomeWidgetData()).toMatchObject({ snapshot: { scopeKey: stored.scopeKey } });
  });

  it('does not clobber a snapshot written after the restore read started', async () => {
    const stale = snapshotFor([]);
    const staleRaw = JSON.stringify(stale);
    store.set(SNAPSHOT_KEY, staleRaw);
    store.set(SCOPE_KEY, 'stale-scope');

    // Hold the restore read open so a live publish can land mid-read.
    const gate = deferred();
    secureStoreMock.getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return staleRaw;
    });

    const restorePromise = restorePersistedGlanceable();

    // A live publish lands while the persisted read is still pending.
    const fresh = snapshotFor([{ status: 'busy' }]);
    persistGlanceableSink.publish(fresh);

    gate.resolve();
    await restorePromise;

    expect(getLastGlanceableSnapshot()).toEqual(fresh);
    expect(getLocalScopeKey()).toBe(fresh.scopeKey);
  });

  it('rejects a malformed stored record and keeps no snapshot', async () => {
    store.set(SNAPSHOT_KEY, JSON.stringify({ schemaVersion: 1, revision: 'nope' }));
    store.set(SCOPE_KEY, 'scope');

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toBeNull();
  });

  it('does not clobber an in-memory state already set before the restore read', async () => {
    // A stale persisted record from a prior session sits on disk.
    const stale = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stale));
    store.set(SCOPE_KEY, 'stale-scope');

    // A logout blank landed in memory before restore started (a remount, not a
    // JS restart). Its SecureStore mirror is not part of this test, so the
    // disk still holds the stale record.
    const blank = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      status: 'signed_out',
    });
    _setLastGlanceableSnapshotForTests(blank);

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(blank);
    expect(getLocalScopeKey()).toBe(blank.scopeKey);
  });

  it('restores a schema-valid stored record', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(stored);
    expect(getLocalScopeKey()).toBe(stored.scopeKey);
    expect(isGlanceableRestoreUnavailable()).toBe(false);
  });

  it('leaves the scope unconfirmed for a record of another account', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(ACTIVE_USER_ID_KEY, 'u2');

    await restorePersistedGlanceable();

    // The record still seeds the revision the next publisher must outrank, but
    // it never becomes this process's scope: the drawn frame and the
    // waiting-ask fence both key off that one value.
    expect(getLastGlanceableSnapshot()).toEqual(stored);
    expect(getLocalScopeKey()).toBeNull();
  });

  it('leaves the scope unconfirmed when no account is signed in', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(stored);
    expect(getLocalScopeKey()).toBeNull();
  });

  it('flags an unreadable mirror so a caller can tell it from an absent record', async () => {
    // A locked keychain (expo-secure-store's default WHEN_UNLOCKED access): the
    // record may exist but cannot be read.
    secureStoreMock.getItemAsync.mockRejectedValueOnce(new Error('keychain locked'));

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toBeNull();
    expect(isGlanceableRestoreUnavailable()).toBe(true);
    expect(isGlanceableRestoreSettled()).toBe(true);
  });

  it('reads a refused keychain as unavailable', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stored, details: details }));

    // The cached state the app installed at launch says the keychain answers;
    // the device has locked since, so every call is refused.
    setProtectedDataAvailable(false);
    secureStoreMock.getItemAsync.mockRejectedValue(new Error(LOCKED_REFUSAL));
    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toBeNull();
    expect(getLocalScopeKey()).toBeNull();
    expect(isGlanceableRestoreUnavailable()).toBe(true);
    expect(isGlanceableRestoreSettled()).toBe(true);
    // The mirror is written AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY, so a locked
    // device still tries the read; the refusal is what leaves the records
    // untouched for the next unlocked start.
    expect(secureStoreMock.getItemAsync).toHaveBeenCalled();
  });

  it('does not read a locked null as an empty mirror', async () => {
    // iOS can answer null for an item it will not hand over while the keychain
    // is closed. A null snapshot is not proof that nothing owns the surface —
    // the Live Activity sweep ends every card on one — so the restore has to
    // flag the read instead of leaving it looking empty.
    setProtectedDataAvailable(false);
    secureStoreMock.getItemAsync.mockResolvedValue(null);
    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toBeNull();
    expect(isGlanceableRestoreUnavailable()).toBe(true);
  });

  it('does not report a restore settled until the first read finishes', async () => {
    const gate = deferred();
    secureStoreMock.getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return null;
    });

    const restore = restorePersistedGlanceable();

    // A caller that reads a null snapshot must not treat it as "nothing
    // persisted" until the read that could fill it has settled.
    expect(isGlanceableRestoreSettled()).toBe(false);

    gate.resolve();
    await restore;

    expect(isGlanceableRestoreSettled()).toBe(true);
  });

  it('reports a later in-flight read as unsettled, not only the first', async () => {
    // The first read settles with nothing on disk, so a caller would read the
    // null snapshot as "nothing persisted". A later read re-opens that window:
    // the record it is about to consult may still name a card owner.
    await restorePersistedGlanceable();
    expect(isGlanceableRestoreSettled()).toBe(true);

    const gate = deferred();
    secureStoreMock.getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return null;
    });

    const restore = restorePersistedGlanceable();

    expect(isGlanceableRestoreSettled()).toBe(false);

    gate.resolve();
    await restore;

    expect(isGlanceableRestoreSettled()).toBe(true);
  });

  it('resumes a waiter when the last in-flight read lands', async () => {
    await restorePersistedGlanceable();
    // Nothing in flight: a waiter parked after the fact resumes at once.
    await whenGlanceableRestoresSettle();

    const gate = deferred();
    secureStoreMock.getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return null;
    });
    const restore = restorePersistedGlanceable();

    let resumed = false;
    const waiting = (async () => {
      await whenGlanceableRestoresSettle();
      resumed = true;
    })();
    await Promise.resolve();
    expect(resumed).toBe(false);

    gate.resolve();
    await restore;
    await waiting;

    expect(resumed).toBe(true);
  });

  it('resumes a waiter when a read that fails settles', async () => {
    const gate = deferred();
    secureStoreMock.getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error('keychain locked');
    });
    const restore = restorePersistedGlanceable();

    let resumed = false;
    const waiting = (async () => {
      await whenGlanceableRestoresSettle();
      resumed = true;
    })();

    gate.resolve();
    await restore;
    await waiting;

    // The failure still settles the read, so the waiter resumes and reads the
    // unreadable flag itself.
    expect(resumed).toBe(true);
    expect(isGlanceableRestoreUnavailable()).toBe(true);
  });

  it('clears the unreadable flag after a read that succeeds', async () => {
    _setGlanceableRestoreUnavailableForTests(true);

    await restorePersistedGlanceable();

    expect(isGlanceableRestoreUnavailable()).toBe(false);
  });

  // The mirror written by the previous release at schema version 1 carries no
  // newest-result keys. Rejecting it would drop the last counts and scope key
  // of a widget that survived the app upgrade, so it restores with the fact
  // absent.
  it('restores a record written before the newest-result fields existed', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    const { newestResultKind: _kind, newestResultAt: _at, ...previousRelease } = stored;
    store.set(SNAPSHOT_KEY, JSON.stringify(previousRelease));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual({
      ...previousRelease,
      newestResultKind: null,
      newestResultAt: null,
    });
    expect(getLocalScopeKey()).toBe(stored.scopeKey);
  });

  it('does not clobber a publish that lands during the legacy scope-key read', async () => {
    const scopeKey = buildOpaqueScopeKey({ userId: 'u1', organizationId: null });
    const otherScope = buildOpaqueScopeKey({ userId: 'u2', organizationId: null });
    store.set(SCOPE_KEY, scopeKey);
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    secureStoreMock.getItemAsync.mockImplementation((key: string) => {
      const value = store.get(key) ?? null;
      if (key === SCOPE_KEY) {
        // The live publish lands after the identity read and while the legacy
        // entry is being read.
        persistGlanceableSink.publish({ ...snapshotFor([]), scopeKey: otherScope });
      }
      return Promise.resolve(value);
    });

    await restorePersistedGlanceable();

    // The publish owns the scope, the same as one that lands during either
    // earlier read of the restore.
    expect(getLocalScopeKey()).toBe(otherScope);
  });

  // The previous release stored the snapshot and the scope key as two records.
  // An install that upgrades with that pair on disk must still restore, and the
  // record's own scope key is what a restart uses from then on.
  it('restores a record the previous release wrote as two keys', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    const restarted = await restartPersistModule();
    await restarted.restorePersistedGlanceable();

    expect(restarted.getLastGlanceableSnapshot()).toEqual(stored);
    expect(restarted.getLocalScopeKey()).toBe(stored.scopeKey);
  });

  it('fills the scope from a legacy key the signed-in account confirms', async () => {
    const scopeKey = buildOpaqueScopeKey({ userId: 'u1', organizationId: null });
    store.set(SCOPE_KEY, scopeKey);
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    const restarted = await restartPersistModule();
    await restarted.restorePersistedGlanceable();

    expect(restarted.getLastGlanceableSnapshot()).toBeNull();
    expect(restarted.getLocalScopeKey()).toBe(scopeKey);
  });

  // The entry names the scope the previous release published for, not the one
  // holding the device now: an account that does not match leaves this process
  // without a scope, which is what every reader of it fails closed on.
  it('does not fill the scope from a legacy key the account does not confirm', async () => {
    store.set(SCOPE_KEY, 'legacy-scope');
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    const restarted = await restartPersistModule();
    await restarted.restorePersistedGlanceable();

    expect(restarted.getLastGlanceableSnapshot()).toBeNull();
    expect(restarted.getLocalScopeKey()).toBeNull();
  });

  it('restores the Home-widget record on the signed-in scope', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stored, details: details }));
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();

    // The record is adopted only when its scope is the signed-in one.
    expect(getLastHomeWidgetData()).toMatchObject({ snapshot: { scopeKey: stored.scopeKey } });
  });

  it('leaves a Home-widget record of another scope unadopted', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stored, details: details }));
    store.set(ACTIVE_USER_ID_KEY, 'u2');

    await restorePersistedGlanceable();

    // The glanceable record still restores: its revision and scope feed the
    // fences the signed-in context verifies before it writes anything.
    expect(getLastGlanceableSnapshot()).toEqual(stored);
    expect(getLastHomeWidgetData()).toBeNull();
  });

  it('draws a record on the signed-in scope and only on the signed-in scope', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));

    store.set(ACTIVE_USER_ID_KEY, 'u1');
    await restorePersistedGlanceable();
    expect(getGlanceableSnapshotForSignedInScope()).toEqual(stored);

    _resetGlanceablePersistForTests();
    _setSecureStoreForTests(secureStoreMock);
    store.set(ACTIVE_USER_ID_KEY, 'u2');
    await restorePersistedGlanceable();
    // The revision still seeds the next publisher, but no surface draws it.
    expect(getLastGlanceableSnapshot()).toEqual(stored);
    expect(getGlanceableSnapshotForSignedInScope()).toBeNull();
  });

  it('leaves the Home-widget record unadopted when the identity is unreadable', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stored, details: details }));
    secureStoreMock.getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.reject(new Error('keychain locked'))
        : Promise.resolve(store.get(key) ?? null)
    );

    await restorePersistedGlanceable();

    // An unreadable identity is "unknown", never a match; the mirror itself
    // still read, so it is not reported as unavailable.
    expect(getLastHomeWidgetData()).toBeNull();
    expect(isGlanceableRestoreUnavailable()).toBe(false);
  });

  it('keeps a terminal blank and cleared Home data over stale persisted mirrors', async () => {
    const stale = snapshotFor([{ status: 'busy' }]);
    const staleHome = {
      snapshot: stale,
      details: { ...details, primaryTitle: 'Private migration' },
    };
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    clearHomeWidgetData();
    const terminal = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1,
      status: 'privacy',
    });
    persistGlanceableSink.publish(terminal);
    await _flushGlanceableMirrorForTests();
    await _flushHomeWidgetMirrorForTests();

    // The terminal mirror writes failed or are still queued, leaving stale
    // records on disk for the still-signed-in identity.
    store.set(SNAPSHOT_KEY, JSON.stringify(stale));
    store.set(SCOPE_KEY, stale.scopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify(staleHome));

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(terminal);
    expect(getLocalScopeKey()).toBe(terminal.scopeKey);
    expect(getLastHomeWidgetData()).toBeNull();
  });

  it('does not overwrite an already-adopted scope from a confirmed legacy key', async () => {
    const stale = snapshotFor([{ status: 'busy' }]);
    const legacyScopeKey = buildOpaqueScopeKey({ userId: 'u1', organizationId: null });
    store.set(SCOPE_KEY, legacyScopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stale, details }));
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    adoptGlanceableScopeKey('terminal:privacy');

    await restorePersistedGlanceable();

    expect(getLocalScopeKey()).toBe('terminal:privacy');
    expect(getLastHomeWidgetData()).toBeNull();
  });

  it('prefers a canonical terminal snapshot over a newer-timestamped legacy record', async () => {
    const legacy = snapshotFor([{ status: 'busy' }]);
    const aheadLegacy = { ...legacy, updatedAt: new Date(NOW + 1_000_000).toISOString() };
    const terminal = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      status: 'privacy',
    });
    store.set(SNAPSHOT_KEY, JSON.stringify(aheadLegacy));
    store.set(SCOPE_KEY, aheadLegacy.scopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: terminal, details }));
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(terminal);
    expect(getLocalScopeKey()).toBeNull();
    expect(getLastHomeWidgetData()).toBeNull();
  });

  it('does not restore Home data after a cold start on a terminal snapshot', async () => {
    const stale = snapshotFor([{ status: 'busy' }]);
    const terminal = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1,
      status: 'privacy',
    });
    store.set(SNAPSHOT_KEY, JSON.stringify(terminal));
    store.set(SCOPE_KEY, stale.scopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stale, details }));
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(terminal);
    expect(getLocalScopeKey()).toBeNull();
    expect(getLastHomeWidgetData()).toBeNull();
  });

  it('does not restore Home data for another scope when the glanceable record mismatches', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    const other = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u2',
      organizationId: null,
      now: NOW,
    });
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(SCOPE_KEY, stored.scopeKey);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: other, details }));
    store.set(ACTIVE_USER_ID_KEY, 'u2');

    await restorePersistedGlanceable();

    expect(getLocalScopeKey()).toBeNull();
    expect(getLastHomeWidgetData()).toBeNull();
  });

  it('keeps cleared Home data cleared when restore is called directly', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    clearHomeWidgetData();
    await _flushHomeWidgetMirrorForTests();
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stored, details }));

    await restoreHomeWidgetData(stored.scopeKey);

    expect(getLastHomeWidgetData()).toBeNull();
  });

  it('skips keychain reads after a restore settled on a matching record', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();
    expect(getLocalScopeKey()).toBe(stored.scopeKey);
    secureStoreMock.getItemAsync.mockClear();

    await restorePersistedGlanceable();

    expect(secureStoreMock.getItemAsync).not.toHaveBeenCalled();
    expect(getLastGlanceableSnapshot()).toEqual(stored);
  });

  it('skips keychain reads after a restore settled on a mismatched record', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(ACTIVE_USER_ID_KEY, 'u2');

    await restorePersistedGlanceable();
    expect(getLocalScopeKey()).toBeNull();
    secureStoreMock.getItemAsync.mockClear();

    await restorePersistedGlanceable();

    expect(secureStoreMock.getItemAsync).not.toHaveBeenCalled();
  });

  it('retries a restore whose identity was unresolved', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    secureStoreMock.getItemAsync.mockImplementation(key =>
      key === ACTIVE_USER_ID_KEY
        ? Promise.reject(new Error('keychain locked'))
        : Promise.resolve(store.get(key) ?? null)
    );

    await restorePersistedGlanceable();
    expect(getLastGlanceableSnapshot()).toEqual(stored);
    expect(getLocalScopeKey()).toBeNull();

    secureStoreMock.getItemAsync.mockImplementation(defaultGetItem);
    await restorePersistedGlanceable();

    expect(getLocalScopeKey()).toBe(stored.scopeKey);
    const identityReads = secureStoreMock.getItemAsync.mock.calls.filter(
      ([key]) => key === ACTIVE_USER_ID_KEY
    );
    expect(identityReads).toHaveLength(2);
  });

  it('coalesces concurrent restores into one set of keychain reads', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    const gate = deferred();
    secureStoreMock.getItemAsync.mockImplementation(async (key: string) => {
      if (key === SNAPSHOT_KEY || key === ACTIVE_USER_ID_KEY) {
        await gate.promise;
      }
      return store.get(key) ?? null;
    });

    const first = restorePersistedGlanceable();
    const second = restorePersistedGlanceable();
    expect(second).toBe(first);
    expect(isGlanceableRestoreSettled()).toBe(false);

    gate.resolve();
    await Promise.all([first, second]);

    expect(
      secureStoreMock.getItemAsync.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)
    ).toHaveLength(1);
    expect(isGlanceableRestoreSettled()).toBe(true);
    expect(getLastGlanceableSnapshot()).toEqual(stored);
    expect(getRestoredSignedInScope()).toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: null,
    });
  });

  it('coalesces a concurrent retry after an unavailable read with a restored snapshot', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    await restorePersistedGlanceable();
    // The snapshot and resolved scope are already in memory, but the last read
    // was flagged unavailable, so the next restore must retry.
    _setGlanceableRestoreUnavailableForTests(true);

    const gate = deferred();
    secureStoreMock.getItemAsync.mockImplementation(async (key: string) => {
      if (key === SNAPSHOT_KEY) {
        await gate.promise;
      }
      return store.get(key) ?? null;
    });
    secureStoreMock.getItemAsync.mockClear();

    const first = restorePersistedGlanceable();
    const second = restorePersistedGlanceable();

    expect(second).toBe(first);
    expect(isGlanceableRestoreSettled()).toBe(false);

    gate.resolve();
    await Promise.all([first, second]);

    expect(isGlanceableRestoreSettled()).toBe(true);
    expect(
      secureStoreMock.getItemAsync.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)
    ).toHaveLength(1);
  });

  it('starts a fresh read when a waiter retries immediately after an unsettled restore', async () => {
    const gate = deferred();
    const initialReads = new Set([SNAPSHOT_KEY, HOME_WIDGET_DATA_KEY]);
    secureStoreMock.getItemAsync.mockImplementation(async (key: string) => {
      if (initialReads.delete(key)) {
        await gate.promise;
        return null;
      }
      return store.get(key) ?? null;
    });

    const restore = restorePersistedGlanceable();
    let retry: Promise<void> = restore;
    const waiting = (async () => {
      await whenGlanceableRestoresSettle();
      retry = restorePersistedGlanceable();
    })();

    // The settled read saw an empty mirror; the next read sees a record.
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(SNAPSHOT_KEY, JSON.stringify(stored));
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    secureStoreMock.getItemAsync.mockClear();

    gate.resolve();
    await restore;
    await waiting;

    expect(retry).not.toBe(restore);
    await retry;

    expect(
      secureStoreMock.getItemAsync.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)
    ).toHaveLength(1);
    expect(getLastGlanceableSnapshot()).toEqual(stored);
  });
});

describe('getRestoredSignedInScope', () => {
  it('retains the authenticated scope for the launch that awaits the restore', async () => {
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    store.set(ORGANIZATION_STORAGE_KEY, 'org-1');

    expect(getRestoredSignedInScope()).toBeNull();
    await restorePersistedGlanceable();

    expect(getRestoredSignedInScope()).toEqual({
      status: 'known',
      userId: 'u1',
      organizationId: 'org-1',
    });
  });

  it('clears the retained scope on a live publish', async () => {
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    await restorePersistedGlanceable();
    expect(getRestoredSignedInScope()).not.toBeNull();

    persistGlanceableSink.publish(snapshotFor([{ status: 'busy' }]));

    expect(getRestoredSignedInScope()).toBeNull();
  });

  it('clears the retained scope on a scope adoption', async () => {
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    await restorePersistedGlanceable();

    adoptGlanceableScopeKey('another-scope');

    expect(getRestoredSignedInScope()).toBeNull();
  });

  it('clears the retained scope when a new restore starts', async () => {
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    await restorePersistedGlanceable();
    expect(getRestoredSignedInScope()).not.toBeNull();

    const next = restorePersistedGlanceable();
    expect(getRestoredSignedInScope()).toBeNull();
    await next;
  });

  it('clears the retained scope on an auth-epoch transition', async () => {
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    await restorePersistedGlanceable();
    expect(getRestoredSignedInScope()).not.toBeNull();

    bumpAuthEpoch();

    expect(getRestoredSignedInScope()).toBeNull();
  });

  it('expires the retained scope after its short TTL', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    try {
      await restorePersistedGlanceable();
      expect(getRestoredSignedInScope()).not.toBeNull();

      nowSpy.mockReturnValue(NOW + 5_000);

      expect(getRestoredSignedInScope()).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('retains nothing when the snapshot read was unreadable before the scope', async () => {
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    secureStoreMock.getItemAsync.mockImplementation(key =>
      key === SNAPSHOT_KEY
        ? Promise.reject(new Error(LOCKED_REFUSAL))
        : Promise.resolve(store.get(key) ?? null)
    );

    await restorePersistedGlanceable();

    expect(isGlanceableRestoreUnavailable()).toBe(true);
    expect(getRestoredSignedInScope()).toBeNull();
  });
});

describe('the Home-widget record while the device is locked', () => {
  it('leaves a refused record unread while the device is locked', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: stored, details: details }));

    setProtectedDataAvailable(false);
    secureStoreMock.getItemAsync.mockRejectedValue(new Error(LOCKED_REFUSAL));
    await restoreHomeWidgetData(stored.scopeKey);

    // The record is still on disk for the next unlocked start: a refused read
    // drains nothing and adopts nothing, and it is attempted rather than
    // skipped because the item is readable while locked.
    expect(getLastHomeWidgetData()).toBeNull();
    expect(secureStoreMock.getItemAsync).toHaveBeenCalled();
    expect(store.get(HOME_WIDGET_DATA_KEY)).toBe(
      JSON.stringify({ snapshot: stored, details: details })
    );
  });

  it('mirrors the record while the device is locked', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }]);

    setProtectedDataAvailable(false);
    rememberHomeWidgetData({ snapshot, details });
    await _flushHomeWidgetMirrorForTests();

    // A background publish lands even with the screen locked, so the widget
    // reads the newest record after the process dies.
    expect(getLastHomeWidgetData()).toMatchObject({ snapshot: { scopeKey: snapshot.scopeKey } });
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(
      HOME_WIDGET_DATA_KEY,
      JSON.stringify({ snapshot, details })
    );
  });
});

describe('mirror writes', () => {
  it('mirrors the frame while the device is locked', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }]);

    setProtectedDataAvailable(false);
    persistGlanceableSink.publish(snapshot);
    await _flushGlanceableMirrorForTests();

    expect(getLastGlanceableSnapshot()).toEqual(snapshot);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(
      HOME_WIDGET_DATA_KEY,
      JSON.stringify({ snapshot, details })
    );
  });

  // A publish is fire-and-forget, so without a chain the slow happy frame can
  // reach SecureStore after the terminal blank that replaced it, and the next
  // JS restart brings back a state the user already left.
  it('leaves the later blank on disk when an earlier publish is still writing', async () => {
    const gate = deferred();
    let writes = 0;
    secureStoreMock.setItemAsync.mockImplementation(async (key: string, value: string) => {
      writes += 1;
      if (writes === 1) {
        // The happy frame's write is slow: it settles only after the terminal
        // blank has been published.
        await gate.promise;
      }
      store.set(key, value);
    });

    const happy = snapshotFor([{ status: 'busy' }]);
    const blank = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1,
      status: 'signed_out',
    });

    persistGlanceableSink.publish(happy);
    persistGlanceableSink.publish(blank);
    gate.resolve();
    await _flushGlanceableMirrorForTests();

    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toMatchObject({
      snapshot: { status: 'signed_out' },
    });

    const restarted = await restartPersistModule();
    await restarted.restorePersistedGlanceable();

    expect(restarted.getLastGlanceableSnapshot()).toEqual(blank);
    // A terminal key never equals a signed-in scope's, so the record names no
    // scope this process may act for: the surfaces draw its blank copy only
    // while it is the frame this process published.
    expect(restarted.getLocalScopeKey()).toBeNull();
  });

  it('ignores a stale generic replay for a newer Home record the persist sink never saw', async () => {
    const newer = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1_000,
    });
    rememberHomeWidgetData({ snapshot: newer, details });
    // A local replay carries a higher device revision than the server-built
    // Home record (revision 1) even though its updatedAt is older.
    const stale = buildGlanceableSnapshot({
      sessions: [{ status: 'idle' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: 1,
    });

    persistGlanceableSink.publish(stale);
    await _flushGlanceableMirrorForTests();

    expect(stale.revision).toBeGreaterThan(newer.revision);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toEqual({
      snapshot: newer,
      details,
    });
  });

  it('ignores a stale non-Home replay against a newer server-built Home record', async () => {
    const newer = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1_000,
    });
    rememberHomeWidgetData({ snapshot: newer, details });
    const stale = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW,
      previousRevision: 1,
      status: 'stale',
    });

    persistGlanceableSink.publish(stale);
    await _flushGlanceableMirrorForTests();

    expect(stale.revision).toBeGreaterThan(newer.revision);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toEqual({
      snapshot: newer,
      details,
    });
  });

  it('stores a non-Home stale snapshot beside the retained Home record', async () => {
    const home = snapshotFor([{ status: 'busy' }]);
    const homeDetails = { ...details, primaryTitle: 'Quarterly migration' };
    rememberHomeWidgetData({ snapshot: home, details: homeDetails });
    await _flushHomeWidgetMirrorForTests();
    const version = getHomeWidgetDataVersion();
    let notifications = 0;
    const unsubscribe = subscribeHomeWidgetData(() => {
      notifications += 1;
    });

    try {
      const stale = buildGlanceableSnapshot({
        sessions: [{ status: 'busy' }],
        userId: 'u1',
        organizationId: null,
        now: NOW + 1_000,
        status: 'stale',
      });

      persistGlanceableSink.publish(stale);
      await _flushGlanceableMirrorForTests();

      expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toEqual({
        snapshot: home,
        details: homeDetails,
        glanceableSnapshot: stale,
      });
      expect(getLastHomeWidgetData()).toEqual({ snapshot: home, details: homeDetails });
      expect(getHomeWidgetDataVersion()).toBe(version);
      expect(notifications).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it('skips rewriting an identical snapshot across publish and startOrUpdate', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }]);

    persistGlanceableSink.publish(snapshot);
    await _flushGlanceableMirrorForTests();
    persistGlanceableSink.startOrUpdate(snapshot, { userId: 'u1', organizationId: null });
    await _flushGlanceableMirrorForTests();
    persistGlanceableSink.publish(snapshot);
    await _flushGlanceableMirrorForTests();

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(
      HOME_WIDGET_DATA_KEY,
      JSON.stringify({ snapshot, details })
    );
    expect(getLastGlanceableSnapshot()).toEqual(snapshot);
  });

  it('coalesces a burst of publishes to the latest snapshot', async () => {
    const gate = deferred();
    let writes = 0;
    secureStoreMock.setItemAsync.mockImplementation(async (key: string, value: string) => {
      writes += 1;
      if (writes === 1) {
        await gate.promise;
      }
      store.set(key, value);
    });

    const first = snapshotFor([{ status: 'busy' }]);
    const middle = snapshotFor([{ status: 'idle' }]);
    const last = snapshotFor([{ status: 'idle' }, { status: 'busy' }]);

    persistGlanceableSink.publish(first);
    persistGlanceableSink.publish(middle);
    persistGlanceableSink.publish(last);
    gate.resolve();
    await _flushGlanceableMirrorForTests();

    expect(writes).toBe(2);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toMatchObject({
      snapshot: last,
    });
  });

  it('skips the second write when a burst returns to the in-flight snapshot', async () => {
    const gate = deferred();
    let writes = 0;
    secureStoreMock.setItemAsync.mockImplementation(async (key: string, value: string) => {
      writes += 1;
      if (writes === 1) {
        await gate.promise;
      }
      store.set(key, value);
    });

    const first = snapshotFor([{ status: 'busy' }]);
    const other = snapshotFor([{ status: 'idle' }]);

    persistGlanceableSink.publish(first);
    persistGlanceableSink.publish(other);
    persistGlanceableSink.publish(first);
    gate.resolve();
    await _flushGlanceableMirrorForTests();

    expect(writes).toBe(1);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toMatchObject({
      snapshot: first,
    });
  });

  it('retries an identical snapshot after a failed mirror write', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }]);
    secureStoreMock.setItemAsync.mockRejectedValueOnce(new Error(LOCKED_REFUSAL));

    persistGlanceableSink.publish(snapshot);
    await _flushGlanceableMirrorForTests();
    persistGlanceableSink.publish(snapshot);
    await _flushGlanceableMirrorForTests();

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(2);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toMatchObject({
      snapshot,
    });
  });

  it('retries a matching publish accepted while a failing write is still in flight', async () => {
    const happy = snapshotFor([{ status: 'busy' }]);
    const blank = buildGlanceableSnapshot({
      sessions: [],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1,
      status: 'signed_out',
    });

    persistGlanceableSink.publish(happy);
    await _flushGlanceableMirrorForTests();

    const gate = deferred();
    let writes = 0;
    secureStoreMock.setItemAsync.mockImplementation(async (key: string, value: string) => {
      writes += 1;
      if (writes === 1) {
        await gate.promise;
        throw new Error(LOCKED_REFUSAL);
      }
      store.set(key, value);
    });

    // The terminal blank is published again while its first write is still in
    // flight. The matching publish stays queued, so the refused write retries
    // and clears the earlier happy frame without a third publish.
    persistGlanceableSink.publish(blank);
    persistGlanceableSink.publish(blank);
    gate.resolve();
    await _flushGlanceableMirrorForTests();

    expect(writes).toBe(2);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toMatchObject({
      snapshot: blank,
    });
  });

  it('skips rewriting and notifying for unchanged Home widget data', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }]);
    const data = { snapshot, details };
    let notifications = 0;
    const unsubscribe = subscribeHomeWidgetData(() => {
      notifications += 1;
    });

    try {
      expect(rememberHomeWidgetData(data)).toBe(true);
      await _flushHomeWidgetMirrorForTests();
      const version = getHomeWidgetDataVersion();

      expect(rememberHomeWidgetData(data)).toBe(true);
      await _flushHomeWidgetMirrorForTests();

      expect(getHomeWidgetDataVersion()).toBe(version);
      expect(notifications).toBe(1);
      expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('clears the Home widget mirror once and still notifies on redundant empty clears', async () => {
    let notifications = 0;
    const unsubscribe = subscribeHomeWidgetData(() => {
      notifications += 1;
    });

    try {
      clearHomeWidgetData();
      await _flushHomeWidgetMirrorForTests();
      clearHomeWidgetData();
      await _flushHomeWidgetMirrorForTests();
    } finally {
      unsubscribe();
    }

    expect(notifications).toBe(2);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith(
      HOME_WIDGET_DATA_KEY,
      JSON.stringify(null)
    );
  });

  it('coalesces a burst of Home widget records to the latest record', async () => {
    const gate = deferred();
    let writes = 0;
    secureStoreMock.setItemAsync.mockImplementation(async (key: string, value: string) => {
      writes += 1;
      if (writes === 1) {
        await gate.promise;
      }
      store.set(key, value);
    });

    const first = snapshotFor([{ status: 'busy' }]);
    const middle = snapshotFor([{ status: 'idle' }]);
    const last = snapshotFor([{ status: 'idle' }, { status: 'busy' }]);

    rememberHomeWidgetData({ snapshot: first, details });
    rememberHomeWidgetData({ snapshot: middle, details });
    rememberHomeWidgetData({ snapshot: last, details });
    gate.resolve();
    await _flushHomeWidgetMirrorForTests();

    expect(writes).toBe(2);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toEqual({
      snapshot: last,
      details,
    });
  });

  it('skips the second Home write when a burst returns to the in-flight record', async () => {
    const gate = deferred();
    let writes = 0;
    secureStoreMock.setItemAsync.mockImplementation(async (key: string, value: string) => {
      writes += 1;
      if (writes === 1) {
        await gate.promise;
      }
      store.set(key, value);
    });

    const first = snapshotFor([{ status: 'busy' }]);
    const other = snapshotFor([{ status: 'idle' }]);

    rememberHomeWidgetData({ snapshot: first, details });
    rememberHomeWidgetData({ snapshot: other, details });
    rememberHomeWidgetData({ snapshot: first, details });
    gate.resolve();
    await _flushHomeWidgetMirrorForTests();

    expect(writes).toBe(1);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toEqual({
      snapshot: first,
      details,
    });
  });

  it('retries a matching Home widget clear accepted while a failing write is still in flight', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }]);
    const data = { snapshot, details };

    rememberHomeWidgetData(data);
    await _flushHomeWidgetMirrorForTests();
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toEqual(data);

    const gate = deferred();
    let writes = 0;
    secureStoreMock.setItemAsync.mockImplementation(async (key: string, value: string) => {
      writes += 1;
      if (writes === 1) {
        await gate.promise;
        throw new Error(LOCKED_REFUSAL);
      }
      store.set(key, value);
    });

    // Both clears land before the first null write settles. The second clear
    // stays queued, so the refused write retries and removes the stale record
    // without another caller action.
    clearHomeWidgetData();
    clearHomeWidgetData();
    gate.resolve();
    await _flushHomeWidgetMirrorForTests();

    expect(writes).toBe(2);
    expect(store.get(HOME_WIDGET_DATA_KEY)).toBe(JSON.stringify(null));
  });

  it('retries an unchanged Home widget record after a failed mirror write', async () => {
    const snapshot = snapshotFor([{ status: 'busy' }]);
    const data = { snapshot, details };
    secureStoreMock.setItemAsync.mockRejectedValueOnce(new Error(LOCKED_REFUSAL));

    rememberHomeWidgetData(data);
    await _flushHomeWidgetMirrorForTests();
    rememberHomeWidgetData(data);
    await _flushHomeWidgetMirrorForTests();

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(2);
    expect(JSON.parse(store.get(HOME_WIDGET_DATA_KEY) ?? 'null')).toEqual(data);
  });

  it('skips version bumps when Home widget details are unchanged', () => {
    setHomeWidgetDetails(details, NOW);
    const version = getHomeWidgetDataVersion();

    setHomeWidgetDetails(details, NOW);
    expect(getHomeWidgetDataVersion()).toBe(version);

    setHomeWidgetDetails(details, NOW + 1);
    expect(getHomeWidgetDataVersion()).toBe(version + 1);
  });

  // One record per publish carries both facts, so a restart can never pair one
  // publish's snapshot with another publish's scope key.
  it('restores the snapshot and scope from only the canonical Home-widget record', async () => {
    const stored = snapshotFor([{ status: 'busy' }]);
    persistGlanceableSink.publish(stored);
    await _flushGlanceableMirrorForTests();
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    const restarted = await restartPersistModule();
    await restarted.restorePersistedGlanceable();

    expect(restarted.getLastGlanceableSnapshot()).toEqual(stored);
    expect(restarted.getLocalScopeKey()).toBe(stored.scopeKey);
  });

  it('restores the newer canonical snapshot over an older legacy record', async () => {
    const older = snapshotFor([{ status: 'busy' }]);
    const newer = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1_000,
    });
    store.set(SNAPSHOT_KEY, JSON.stringify(older));
    store.set(HOME_WIDGET_DATA_KEY, JSON.stringify({ snapshot: newer, details }));
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(newer);
    expect(getLocalScopeKey()).toBe(newer.scopeKey);
  });

  it('restores the optional glanceable snapshot while retaining the Home record', async () => {
    const home = snapshotFor([{ status: 'busy' }]);
    const stale = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: null,
      now: NOW + 1_000,
      status: 'stale',
    });
    const homeDetails = { ...details, primaryTitle: 'Quarterly migration' };
    store.set(
      HOME_WIDGET_DATA_KEY,
      JSON.stringify({ snapshot: home, details: homeDetails, glanceableSnapshot: stale })
    );
    store.set(ACTIVE_USER_ID_KEY, 'u1');

    await restorePersistedGlanceable();

    expect(getLastGlanceableSnapshot()).toEqual(stale);
    expect(getLastHomeWidgetData()).toEqual({ snapshot: home, details: homeDetails });
  });

  it('restores the snapshot and the scope key of the same publish', async () => {
    const first = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: 'org-1',
      now: NOW,
    });
    const second = buildGlanceableSnapshot({
      sessions: [{ status: 'busy' }],
      userId: 'u1',
      organizationId: 'org-2',
      now: NOW + 1,
    });
    expect(second.scopeKey).not.toBe(first.scopeKey);

    persistGlanceableSink.publish(first);
    persistGlanceableSink.publish(second);
    await _flushGlanceableMirrorForTests();

    // The device holds the org the last publish wrote.
    store.set(ACTIVE_USER_ID_KEY, 'u1');
    store.set(ORGANIZATION_STORAGE_KEY, 'org-2');

    const restarted = await restartPersistModule();
    await restarted.restorePersistedGlanceable();

    expect(restarted.getLastGlanceableSnapshot()).toEqual(second);
    expect(restarted.getLocalScopeKey()).toBe(second.scopeKey);
  });
});
