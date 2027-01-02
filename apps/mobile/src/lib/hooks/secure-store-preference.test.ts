/* eslint-disable max-lines -- one store, one harness: the write-pending suites stay beside the write suites they mirror */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as saveChain from '@/lib/hooks/save-chain';
import { chainSave } from '@/lib/hooks/save-chain';
import {
  deletePendingClearMarker,
  PENDING_CLEAR_MARKER_VALUE,
  readPendingClearMarker,
  writePendingClearMarker,
} from '@/lib/auth/secure-store-value';
import { PENDING_CLEAR_REGISTRY_KEY, pendingClearMarkerKey } from '@/lib/storage-keys';
import {
  addPendingClearKey,
  PENDING_CLEAR_LEGACY_MARKER_READ_TIMEOUT_MS,
  PENDING_CLEAR_REGISTRY_CACHE_TTL_MS,
  PENDING_CLEAR_REGISTRY_IN_FLIGHT_TTL_MS,
  PENDING_CLEAR_REGISTRY_MAX_CACHED_KEYS,
  readPendingClearRegistry,
  readPendingClearRegistryForKey,
  removePendingClearKey,
  resetPendingClearRegistryCache,
} from './pending-clear-registry';
import { createSecureStorePreference } from './secure-store-preference';
import { setProtectedDataAvailable } from '@/lib/protected-data';
import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';

const { getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
  getItemAsync,
  setItemAsync,
  deleteItemAsync,
}));

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException }));

const { announcingToastError } = vi.hoisted(() => ({ announcingToastError: vi.fn() }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: announcingToastError },
}));

// The retrying read imports @/lib/config, whose real module needs the app's
// baked build `extra` and cannot load under Vitest. Vitest also rejects a mock
// factory that omits an export the importer reads, so this stub answers the
// whole surface: every value reads as unset, which keeps the retry helper's
// fault window closed and leaves the failure to the SecureStore mock.
const configStub = vi.hoisted(() => new Proxy({}, { get: () => undefined, has: () => true }));
vi.mock('@/lib/config', () => configStub);

// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => {
    setImmediate(resolve);
  });
}

// eslint-disable-next-line no-empty-function -- the listener body is irrelevant: cases read the store directly
function noopListener(): void {}
const REGISTRY = PENDING_CLEAR_REGISTRY_KEY;

function registryValue(...keys: string[]): string {
  return JSON.stringify({ v: 2, keys: [...keys].sort(), legacyChecked: [...keys].sort() });
}

function migratedRegistryValue(...legacyChecked: string[]): string {
  return JSON.stringify({ v: 2, keys: [], legacyChecked: [...legacyChecked].sort() });
}

function mockStoredValue(value: string | null): void {
  getItemAsync.mockImplementation((key: string) =>
    Promise.resolve(key === REGISTRY ? migratedRegistryValue('k') : value)
  );
}

function mockEmptyStorage(): void {
  mockStoredValue(null);
}

function useMemoryDisk(initial: Record<string, string> = {}): Map<string, string> {
  const entries: Record<string, string> = { [REGISTRY]: migratedRegistryValue('k'), ...initial };
  const disk = new Map<string, string>(Object.entries(entries));
  getItemAsync.mockImplementation(async (key: string) => {
    // Capture at call time so a read started before a write settles still
    // returns the value the store held when the read was made.
    const value = disk.get(key) ?? null;
    await Promise.resolve();
    return value;
  });
  setItemAsync.mockImplementation(async (key: string, value: string) => {
    await Promise.resolve();
    disk.set(key, value);
  });
  deleteItemAsync.mockImplementation(async (key: string) => {
    await Promise.resolve();
    disk.delete(key);
  });
  return disk;
}

async function importFreshStore(): Promise<typeof createSecureStorePreference> {
  vi.resetModules();
  const preference = await import('./secure-store-preference');
  return preference.createSecureStorePreference;
}

describe('createSecureStorePreference', () => {
  beforeEach(() => {
    getItemAsync.mockReset();
    setItemAsync.mockReset();
    deleteItemAsync.mockReset();
    captureException.mockReset();
    announcingToastError.mockReset();
    resetPendingClearRegistryCache();
    mockEmptyStorage();
  });

  it('keeps the default value and reports each failed read once', async () => {
    // Both the stored value and the shared pending-clear registry reject, so
    // each retrying read reports its own failure once. The store must not add
    // a record of its own for any rejection.
    getItemAsync.mockRejectedValue(new Error('disk error'));
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });

    // Tracking the timers before construction: the store starts its read as it
    // is built, so the retry backoff only exists once fake timers are on.
    vi.useFakeTimers();
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });
      // Fake timers stay on, so the backoff must still fire. The wait is on the
      // store's own completion signal, not on a copied delay budget.
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;

      expect(store.get()).toBe(false);
      expect(store.getHasLoaded()).toBe(true);
      expect(store.getIsConfirmed()).toBe(false);
      expect(events.map(event => event.fingerprint)).toEqual([
        ['secure-store-failure', 'read'],
        ['secure-store-failure', 'read'],
      ]);
      expect(captureException).not.toHaveBeenCalled();
      expect(announcingToastError).not.toHaveBeenCalled();
    } finally {
      setTelemetrySink(null);
      vi.useRealTimers();
    }
  });

  it('files no event for a keychain refusal while the device is locked', async () => {
    // iOS rejects every read with this message until unlock; the store keeps
    // its default and the refusal leaves a breadcrumb instead of an event.
    getItemAsync.mockRejectedValue(new Error('User interaction is not allowed'));
    const events: TelemetryEvent[] = [];
    const breadcrumbs: TelemetryBreadcrumb[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });

    // Tracking the timers before construction: the store starts its read as it
    // is built, so the retry backoff only exists once fake timers are on.
    vi.useFakeTimers();
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;

      expect(store.get()).toBe(false);
      expect(store.getHasLoaded()).toBe(true);
      expect(events).toHaveLength(0);
      expect(breadcrumbs.map(breadcrumb => breadcrumb.message)).toEqual([
        'keychain refused a call while the device was locked',
        'keychain refused a call while the device was locked',
      ]);
      expect(captureException).not.toHaveBeenCalled();
    } finally {
      setTelemetrySink(null);
      setBreadcrumbSink(null);
      vi.useRealTimers();
    }
  });

  it('waits for the keychain to unlock instead of latching the default', async () => {
    // The read starts at construction, which a background push or a resumed
    // timer can reach while iOS still holds the keychain locked. The store must
    // not read in that state, and must not report the default as loaded: it
    // waits for unlock, then reads the persisted value.
    mockStoredValue('true');
    setProtectedDataAvailable(false);
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });
      await flushMicrotasks();

      expect(getItemAsync).not.toHaveBeenCalled();
      expect(store.getHasLoaded()).toBe(false);
      expect(store.getRequested()).toBe(false);

      setProtectedDataAvailable(true);
      await store.whenLoaded();

      expect(getItemAsync).toHaveBeenCalledTimes(2);
      expect(store.getRequested()).toBe(true);
      expect(store.getHasLoaded()).toBe(true);
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('settles whenLoaded() while the lock outlasts the wait and reads once at unlock', async () => {
    // A headless press handler cannot wait for an unlock that may not come. The
    // bounded wait ends with the value unknown rather than absent, so
    // whenLoaded() settles with nothing claimed and no read against the locked
    // keychain, and the first read after the unlock applies what the disk holds.
    mockStoredValue('true');
    setProtectedDataAvailable(false);

    // Tracking the timers before construction: the store starts its bounded
    // wait as it is built.
    vi.useFakeTimers();
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });

      // The bound runs out with the device still locked.
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(store.whenLoaded()).resolves.toBeUndefined();
      expect(getItemAsync).not.toHaveBeenCalled();
      expect(store.getHasLoaded()).toBe(false);
      expect(store.getRequested()).toBe(false);

      // The unlock is the store's one re-read, and it applies the value.
      setProtectedDataAvailable(true);
      await vi.waitFor(() => {
        expect(store.getRequested()).toBe(true);
      });
      expect(getItemAsync).toHaveBeenCalledTimes(2);
      expect(store.getHasLoaded()).toBe(true);
    } finally {
      setProtectedDataAvailable(true);
      vi.useRealTimers();
    }
  });

  it('waits for the unlock re-read instead of resolving with the default', async () => {
    // A caller that asks whenLoaded() during the unlock re-read must wait for
    // that read: the value is still unknown, so resolving here would hand the
    // language apply and the widget task the default as if it were stored.
    const read = Promise.withResolvers<string | null>();
    getItemAsync
      .mockReturnValueOnce(read.promise)
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      .mockImplementation((key: string) =>
        Promise.resolve(key === REGISTRY ? migratedRegistryValue('k') : null)
      );
    setProtectedDataAvailable(false);

    // Tracking the timers before construction: the store starts its bounded
    // wait as it is built.
    vi.useFakeTimers();
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });

      await vi.advanceTimersByTimeAsync(5_000);
      await store.whenLoaded();

      // The bounded wait ended with the value unknown: nothing may claim it
      // loaded, and the locked keychain was never read.
      expect(store.getHasLoaded()).toBe(false);
      expect(getItemAsync).not.toHaveBeenCalled();

      // The unlock starts the re-read, and the caller that asks now waits for
      // it instead of being handed the default.
      setProtectedDataAvailable(true);
      let settled = false;
      const waiting = (async () => {
        await store.whenLoaded();
        settled = true;
      })();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(store.getHasLoaded()).toBe(false);

      read.resolve('true');
      await waiting;
      expect(settled).toBe(true);
      expect(store.getRequested()).toBe(true);
      expect(store.getHasLoaded()).toBe(true);
    } finally {
      setProtectedDataAvailable(true);
      vi.useRealTimers();
    }
  });

  it('re-reads after a clear() that lands during the locked window', async () => {
    // A sign-out during the locked window must not strand the store. The clear
    // bumps the epoch of the read that is already waiting, so the read that then
    // gives up carries an older epoch: an epoch-fenced retry would drop it and
    // leave the value unknown forever. The retry has to survive the clear and
    // re-read what the clear left, which `load()` fences by the epoch it began
    // under.
    mockStoredValue('true');
    setProtectedDataAvailable(false);

    // A save for the same key is on its way, so the clear's delete queues behind
    // it and runs after the unlock instead of being refused while locked.
    const barrier = Promise.withResolvers<undefined>();
    const chained = chainSave('k', async () => {
      await barrier.promise;
    });

    // Tracking the timers before construction: the store starts its bounded
    // wait as it is built.
    vi.useFakeTimers();
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });

      // The sign-out lands inside the locked window, before the bounded wait
      // expires and the read gives up.
      store.clear();

      await vi.advanceTimersByTimeAsync(5_000);
      await store.whenLoaded();
      expect(store.getHasLoaded()).toBe(false);

      setProtectedDataAvailable(true);
      await vi.advanceTimersByTimeAsync(0);

      // The re-read is waiting for the delete the clear queued.
      barrier.resolve(undefined);
      await chained;

      await vi.waitFor(() => {
        expect(store.getHasLoaded()).toBe(true);
      });
      expect(store.get()).toBe(false);
      expect(getItemAsync).toHaveBeenCalled();
      expect(deleteItemAsync).toHaveBeenCalled();
    } finally {
      barrier.resolve(undefined);
      setProtectedDataAvailable(true);
      vi.useRealTimers();
    }
  });

  it('retries a rejected read and applies the value from the retry', async () => {
    getItemAsync
      .mockRejectedValueOnce(new Error('keychain unavailable'))
      .mockImplementation((key: string) =>
        key === REGISTRY ? migratedRegistryValue('k') : 'true'
      );

    // Tracking the timers before construction: the store starts its read as it
    // is built, so the retry backoff only exists once fake timers are on.
    vi.useFakeTimers();
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });
      // The first read rejects; the retry timer must fire before the second
      // attempt can apply the stored value.
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;

      expect(store.get()).toBe(true);
      expect(store.getHasLoaded()).toBe(true);
      expect(store.getIsConfirmed()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('confirms a value supplied by a lock-readable reader', async () => {
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: true,
      parse: raw => raw !== 'false',
      serialize: value => (value ? 'true' : 'false'),
      read: async () => {
        await Promise.resolve();
        return { status: 'value', value: 'false' };
      },
    });

    await store.whenLoaded();

    expect(store.get()).toBe(false);
    expect(store.getIsConfirmed()).toBe(true);
  });

  it('keeps the default unconfirmed when a lock-readable reader cannot confirm it', async () => {
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: true,
      parse: raw => raw !== 'false',
      serialize: value => (value ? 'true' : 'false'),
      read: async () => {
        await Promise.resolve();
        return { status: 'unreadable' };
      },
    });

    await store.whenLoaded();

    expect(store.get()).toBe(true);
    expect(store.getHasLoaded()).toBe(true);
    expect(store.getIsConfirmed()).toBe(false);
  });

  it('shows a toast and keeps the last stored value when the write fails', async () => {
    mockEmptyStorage();
    setItemAsync.mockRejectedValue(new Error('disk full'));
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    store.set(true);
    // The choice is not stored, so the app does not claim it.
    expect(store.get()).toBe(false);

    await store.whenPersisted();

    expect(announcingToastError).toHaveBeenCalledWith('Could not save setting');
    expect(store.get()).toBe(false);
  });

  it('emits the reverted value to listeners when the write fails', async () => {
    mockEmptyStorage();
    setItemAsync.mockRejectedValue(new Error('disk full'));
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    const seen: boolean[] = [];
    const unsubscribe = store.subscribe(() => {
      seen.push(store.getRequested());
    });

    store.set(true);
    await store.whenPersisted();

    expect(seen).toEqual([false]);
    unsubscribe();
  });

  it('applies a choice only once its write lands', async () => {
    mockEmptyStorage();
    const writeGate = Promise.withResolvers<undefined>();
    setItemAsync.mockImplementation(async () => {
      await writeGate.promise;
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    store.set(true);
    // In flight: the newest choice is what the next press builds on, but the
    // rendered value is still the stored one.
    expect(store.getRequested()).toBe(true);
    expect(store.get()).toBe(false);

    writeGate.resolve(undefined);
    await store.whenPersisted();

    expect(store.get()).toBe(true);
    expect(setItemAsync).toHaveBeenCalledTimes(1);
  });

  it('keeps the last durable value visible while a setAsync write runs', async () => {
    mockEmptyStorage();
    const writeGate = Promise.withResolvers<undefined>();
    // The seed write lands at once; the gated one is the pick's write.
    setItemAsync.mockResolvedValueOnce(undefined).mockImplementation(async () => {
      await writeGate.promise;
    });
    const store = createSecureStorePreference<string>({
      key: 'k',
      defaultValue: 'en',
      parse: raw => raw ?? 'en',
      serialize: value => value,
    });

    store.set('en');
    await store.whenPersisted();
    expect(store.get()).toBe('en');

    // A pick that must not change memory until the disk takes it. The write is
    // pending for the language follow, but getRequested() keeps reporting the
    // last durable value: the pick may still be rejected by the disk.
    const applying = store.setAsync('es');
    expect(store.hasPendingWrite()).toBe(true);
    expect(store.getRequested()).toBe('en');

    writeGate.resolve(undefined);
    await expect(applying).resolves.toBe(true);

    expect(store.getRequested()).toBe('es');
    expect(store.hasPendingWrite()).toBe(false);
  });

  it('surfaces the setAsync pick as the pending write target', async () => {
    mockEmptyStorage();
    const writeGate = Promise.withResolvers<undefined>();
    // The seed write lands at once; the gated one is the pick's write.
    setItemAsync.mockResolvedValueOnce(undefined).mockImplementation(async () => {
      await writeGate.promise;
    });
    const store = createSecureStorePreference<string>({
      key: 'k',
      defaultValue: 'en',
      parse: raw => raw ?? 'en',
      serialize: value => value,
    });

    store.set('en');
    await store.whenPersisted();
    expect(store.getPendingWriteTarget()).toBeUndefined();

    // The restore of the language follow reads this: the durable value keeps
    // reading `en` while the write runs, so the pick lives only here.
    const applying = store.setAsync('es');
    expect(store.getPendingWriteTarget()).toBe('es');
    expect(store.getRequested()).toBe('en');

    writeGate.resolve(undefined);
    await expect(applying).resolves.toBe(true);

    expect(store.getPendingWriteTarget()).toBeUndefined();
    expect(store.getRequested()).toBe('es');
  });

  it('keeps the durable value in getRequested after a failed setAsync write', async () => {
    mockEmptyStorage();
    setItemAsync.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('disk refused'));
    const store = createSecureStorePreference<string>({
      key: 'k',
      defaultValue: 'en',
      parse: raw => raw ?? 'en',
      serialize: value => value,
    });

    store.set('en');
    await store.whenPersisted();

    await expect(store.setAsync('es')).resolves.toBe(false);

    // The caller rolls its own apply back; memory keeps the durable choice.
    expect(store.getRequested()).toBe('en');
    expect(store.getPendingWriteTarget()).toBeUndefined();
    expect(store.hasPendingWrite()).toBe(false);
    expect(store.get()).toBe('en');
  });

  it('writes the newest choice, not every choice, when several land during one write', async () => {
    mockEmptyStorage();
    const firstWriteGate = Promise.withResolvers<undefined>();
    setItemAsync.mockImplementationOnce(async () => {
      await firstWriteGate.promise;
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    store.set(true);
    store.set(false);
    store.set(true);
    store.set(false);

    firstWriteGate.resolve(undefined);
    await store.whenPersisted();

    // The first write was already on its way; every later choice collapsed into
    // the newest one, which therefore lands after it.
    expect(setItemAsync.mock.calls.map(call => call[1])).toEqual(['true', 'false']);
    expect(store.get()).toBe(false);
  });

  it('reports a requested null for a nullable store', async () => {
    mockEmptyStorage();
    const writeGate = Promise.withResolvers<undefined>();
    setItemAsync.mockImplementationOnce(async () => {
      await writeGate.promise;
    });
    const store = createSecureStorePreference<string | null>({
      key: 'k',
      defaultValue: null,
      parse: raw => raw,
      serialize: value => value ?? '',
    });

    store.set('chosen');
    // A null target is a real choice ("auto"), not "nothing pending".
    store.set(null);
    expect(store.getRequested()).toBeNull();

    writeGate.resolve(undefined);
    await store.whenPersisted();
    expect(store.get()).toBeNull();
  });

  it('releases whenPersisted() and drops a newer choice when the write fails', async () => {
    mockEmptyStorage();
    const writeGate = Promise.withResolvers<undefined>();
    setItemAsync.mockImplementation(async (_key: string, value: string) => {
      await writeGate.promise;
      if (value === 'true') {
        throw new Error('disk full');
      }
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    store.set(true);
    // A choice made while the failing write is in flight is dropped with it.
    store.set(false);

    writeGate.resolve(undefined);
    await store.whenPersisted();

    expect(announcingToastError).toHaveBeenCalledTimes(1);
    expect(store.get()).toBe(false);
    expect(store.getRequested()).toBe(false);
  });

  it('lets a set() before the initial load resolves win over the disk value', async () => {
    mockStoredValue('true');
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    const unsubscribe = store.subscribe(noopListener);
    store.set(false);
    await flushMicrotasks();

    expect(store.get()).toBe(false);
    unsubscribe();
  });

  it('never repaints a pre-merge choice over the merged value', async () => {
    const pendingRead = Promise.withResolvers<string | null>();
    const writeGate = Promise.withResolvers<undefined>();
    getItemAsync.mockReturnValueOnce(pendingRead.promise);
    setItemAsync.mockImplementationOnce(async () => {
      await writeGate.promise;
    });
    const store = createSecureStorePreference<string[]>({
      key: 'k',
      defaultValue: [],
      parse: raw => (raw ? (JSON.parse(raw) as string[]) : []),
      serialize: value => JSON.stringify(value),
      mergeOnLoad: (disk, pending) => [...new Set([...disk, ...pending])],
    });

    const seen: string[][] = [];
    const unsubscribe = store.subscribe(() => {
      seen.push(store.get());
    });

    // The choice starts its write, then the read settles and reconciles the
    // disk entries into the value, which supersedes that in-flight write: it
    // must not paint its own target back over the merge while the reconciliation
    // write is still to come.
    store.set(['local']);
    pendingRead.resolve('["disk"]');
    await flushMicrotasks();
    writeGate.resolve(undefined);
    await store.whenPersisted();

    // The merged value is visible once the read settles, and no later repaint
    // may drop back to the pre-merge target (which would hide the disk entries
    // until the reconciliation write lands).
    const mergedAt = seen.findIndex(entry => entry.length === 2);
    expect(mergedAt).toBeGreaterThanOrEqual(0);
    expect(seen.slice(mergedAt).every(entry => entry.length === 2)).toBe(true);
    expect(seen.at(-1)).toEqual(['disk', 'local']);
    unsubscribe();
  });

  it('does not claim the list was read when a set lands before the initial read', async () => {
    const pendingRead = Promise.withResolvers<string | null>();
    getItemAsync.mockReturnValueOnce(pendingRead.promise);
    const store = createSecureStorePreference<string[]>({
      key: 'k',
      defaultValue: [],
      parse: raw => (raw === null || raw === '' ? [] : raw.split(',')),
      serialize: value => value.join(','),
      mergeOnLoad: (disk, pending) => [...new Set([...disk, ...pending])],
    });

    /* A screen that adds a server before the first read has to be able to tell
       "the stored list is known" from "the stored list is still on its way". A
       write landing answers neither, so it must not settle the read. */
    const unsubscribe = store.subscribe(noopListener);
    store.set(['local']);
    await store.whenPersisted();
    expect(store.getHasLoaded()).toBe(false);

    pendingRead.resolve('disk');
    await store.whenLoaded();

    expect(store.getHasLoaded()).toBe(true);
    expect(store.get()).toEqual(['disk', 'local']);
    unsubscribe();
  });

  it('keeps the default when clear() runs during an in-flight initial load', async () => {
    const pendingReads: ((raw: string | null) => void)[] = [];
    getItemAsync.mockReturnValue(
      new Promise<string | null>(resolve => {
        pendingReads.push(resolve);
      })
    );
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    const unsubscribe = store.subscribe(noopListener);
    store.clear();
    pendingReads[0]?.('true');
    await flushMicrotasks();

    expect(deleteItemAsync).toHaveBeenCalled();
    expect(store.get()).toBe(false);
    unsubscribe();
  });

  it('confirms the cleared default on a read after clear()', async () => {
    mockStoredValue('true');
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    await store.whenLoaded();
    expect(store.get()).toBe(true);

    store.clear();
    await store.whenCleared();
    mockEmptyStorage();
    await store.refresh();

    expect(store.get()).toBe(false);
    expect(store.getIsConfirmed()).toBe(true);
  });

  it('waits for an in-flight read before refresh resolves', async () => {
    const pendingRead = Promise.withResolvers<string | null>();
    getItemAsync.mockReturnValueOnce(pendingRead.promise);
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    const first = store.refresh();
    const second = store.refresh();
    let settled = 0;
    void (async () => {
      await first;
      settled += 1;
    })();
    void (async () => {
      await second;
      settled += 1;
    })();
    await flushMicrotasks();
    expect(settled).toBe(0);

    pendingRead.resolve('true');
    await Promise.all([first, second]);
    expect(settled).toBe(2);

    expect(store.get()).toBe(true);
    expect(store.getIsConfirmed()).toBe(true);
  });

  it('keeps a pre-clear read out of the store when a set() follows the clear', async () => {
    const pendingRead = Promise.withResolvers<string | null>();
    getItemAsync.mockReturnValueOnce(pendingRead.promise);
    const store = createSecureStorePreference<string[]>({
      key: 'k',
      defaultValue: [],
      parse: raw => (raw ? (JSON.parse(raw) as string[]) : []),
      serialize: value => JSON.stringify(value),
      mergeOnLoad: (disk, pending) => [...new Set([...disk, ...pending])],
    });

    // The read starts at construction, then the clear resets the store and a
    // new choice follows it. The snapshot the read returns describes the state
    // the clear removed, so it must not reach the value or the disk.
    store.clear();
    store.set(['new']);
    pendingRead.resolve('["old"]');
    await store.whenLoaded();
    await store.whenPersisted();

    expect(store.get()).toEqual(['new']);
    expect(store.getRequested()).toEqual(['new']);
    const written = setItemAsync.mock.calls.map(call => call[1] as string);
    expect(written.some(value => value.includes('old'))).toBe(false);
    expect(setItemAsync).toHaveBeenLastCalledWith('k', '["new"]');
  });

  it('shows no disk value when the delete a clear() queued failed', async () => {
    deleteItemAsync.mockRejectedValue(new Error('keychain refused'));
    mockStoredValue('true');
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    /* The read starts at construction, before the clear. Its result is the
       snapshot the clear removed, so the clear fence must discard it: the
       delete spends the whole retry budget without landing, and the store still
       never reports the removed value. */
    vi.useFakeTimers();
    try {
      store.clear();
      const unsubscribe = store.subscribe(noopListener);
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;

      expect(deleteItemAsync).toHaveBeenCalledTimes(4);
      // The value read, the shared registry read, and the serialized registry
      // read addPendingClearKey performs before recording the marker.
      expect(getItemAsync).toHaveBeenCalledTimes(3);
      expect(store.get()).toBe(false);
      expect(store.getRequested()).not.toBe(true);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a refused delete so a clear converges on disk', async () => {
    deleteItemAsync
      .mockRejectedValueOnce(new Error('keychain refused'))
      .mockResolvedValue(undefined);
    mockEmptyStorage();
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    /* One transient refusal must not pin the removed value: the retry lands
       the delete, so the clear's reset stands — the eager read's result is
       fenced off and the store keeps the default. */
    vi.useFakeTimers();
    try {
      store.clear();
      store.subscribe(noopListener);
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;

      expect(deleteItemAsync).toHaveBeenCalledTimes(2);
      expect(deleteItemAsync).not.toHaveBeenCalledWith(REGISTRY, expect.anything());
      expect(getItemAsync).toHaveBeenCalled();
      expect(store.get()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects whenClearedStrict when the queued delete does not land', async () => {
    deleteItemAsync.mockRejectedValue(new Error('keychain refused'));
    mockEmptyStorage();
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    vi.useFakeTimers();
    try {
      store.clear();
      const strict = store.whenClearedStrict();
      const rejected = expect(strict).rejects.toThrow('The stored value could not be cleared');
      await vi.runAllTimersAsync();
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the stored value for a getter with no subscriber', async () => {
    mockStoredValue('true');
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    // Construction starts the value read and its pending-clear registry read:
    // the settings registry's synchronous getter runs with no React tree, so no
    // subscribe() and no preload may be needed for it to see the persisted value.
    expect(getItemAsync).toHaveBeenCalledTimes(2);
    expect(store.getRequested()).toBe(false);

    await store.whenLoaded();

    expect(store.getRequested()).toBe(true);
    expect(store.get()).toBe(true);
  });

  it('construction starts the disk read once and a following subscribe() does not start a second read', async () => {
    const read = Promise.withResolvers<string | null>();
    getItemAsync.mockReturnValueOnce(read.promise);
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    // Construction starts the value read and its pending-clear registry read;
    // nothing has subscribed yet.
    expect(getItemAsync).toHaveBeenCalledTimes(2);

    const unsubscribe = store.subscribe(noopListener);
    // subscribe() only adds the listener, so it must not start another read.
    expect(getItemAsync).toHaveBeenCalledTimes(2);

    read.resolve('true');
    await flushMicrotasks();

    expect(store.get()).toBe(true);
    unsubscribe();
  });

  it('keeps a pending clear across restart when clear fails while locked', async () => {
    const disk = new Map<string, string>([['k', 'true']]);
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      return disk.get(key) ?? null;
    });
    setItemAsync.mockImplementation(async (key: string, value: string) => {
      await Promise.resolve();
      disk.set(key, value);
    });
    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      disk.delete(key);
    });

    // A cold module graph simulates the app process that owned the store before
    // the restart, so the in-process unlock retry cannot finish the delete for
    // the next process.
    vi.resetModules();
    const [{ createSecureStorePreference: create }, protectedData] = await Promise.all([
      import('./secure-store-preference'),
      import('@/lib/protected-data'),
    ]);
    const store = create<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    protectedData.setProtectedDataAvailable(false);
    store.clear();
    await store.whenCleared();

    // The delete was refused while locked, so the stale value stays on disk
    // but the lock-accessible marker records that it must not be exposed.
    expect(deleteItemAsync).not.toHaveBeenCalledWith('k');
    expect(disk.get('k')).toBe('true');
    const migratedRegistry = JSON.stringify({ v: 2, keys: ['k'], legacyChecked: ['k'] });
    expect(disk.get(REGISTRY)).toBe(migratedRegistry);
    expect(setItemAsync).toHaveBeenCalledWith(REGISTRY, migratedRegistry, {
      keychainAccessible: 4,
    });

    // A fresh process after restart reads the marker before applying the stale
    // value, removes it, and treats the cleared preference as null.
    vi.resetModules();
    const { createSecureStorePreference: createAfterRestart } =
      await import('./secure-store-preference');
    const restarted = createAfterRestart<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await restarted.whenLoaded();

    expect(restarted.get()).toBe(false);
    expect(restarted.getHasLoaded()).toBe(true);
    expect(restarted.getIsConfirmed()).toBe(true);
    expect(disk.has('k')).toBe(false);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('deletes a stale value on load when a pending-clear marker is present', async () => {
    const disk = useMemoryDisk({ k: 'true', [REGISTRY]: registryValue('k') });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    await store.whenLoaded();

    expect(store.get()).toBe(false);
    expect(store.getIsConfirmed()).toBe(true);
    expect(store.getHasLoaded()).toBe(true);
    expect(disk.has('k')).toBe(false);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('fails closed when the pending-clear marker cannot be read', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === REGISTRY) {
        await Promise.resolve();
        throw new Error('marker unreadable');
      }
      await Promise.resolve();
      return 'true';
    });

    vi.useFakeTimers();
    try {
      const store = createSecureStorePreference<boolean>({
        key: 'k',
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      });
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;

      expect(store.get()).toBe(false);
      expect(store.getIsConfirmed()).toBe(false);
      expect(store.getHasLoaded()).toBe(true);
      expect(deleteItemAsync).not.toHaveBeenCalled();
      expect(events.map(event => event.fingerprint)).toEqual([['secure-store-failure', 'read']]);
    } finally {
      setTelemetrySink(null);
      vi.useRealTimers();
    }
  });

  it('retries a transient pending-clear marker read before cleaning the stale value', async () => {
    const disk = useMemoryDisk({ k: 'true', [REGISTRY]: registryValue('k') });
    let markerFailures = 1;
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === REGISTRY && markerFailures > 0) {
        markerFailures -= 1;
        throw new Error('keychain refused');
      }
      return disk.get(key) ?? null;
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    vi.useFakeTimers();
    try {
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;
    } finally {
      vi.useRealTimers();
    }

    expect(markerFailures).toBe(0);
    expect(store.get()).toBe(false);
    expect(store.getIsConfirmed()).toBe(true);
    expect(disk.has('k')).toBe(false);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('keeps the newer value when a set() lands during a retried marker read', async () => {
    const disk = useMemoryDisk({ k: '["old"]', [REGISTRY]: registryValue('k') });
    let markerFailures = 1;
    getItemAsync.mockImplementation(async (key: string) => {
      const value = disk.get(key) ?? null;
      await Promise.resolve();
      if (key === REGISTRY && markerFailures > 0) {
        markerFailures -= 1;
        throw new Error('keychain refused');
      }
      return value;
    });
    const store = createSecureStorePreference<string[]>({
      key: 'k',
      defaultValue: [],
      parse: raw => (raw ? (JSON.parse(raw) as string[]) : []),
      serialize: value => JSON.stringify(value),
      mergeOnLoad: (existing, pending) => [...new Set([...existing, ...pending])],
    });

    vi.useFakeTimers();
    try {
      const loading = store.whenLoaded();
      store.set(['new']);
      await store.whenPersisted();
      await vi.runAllTimersAsync();
      await loading;
    } finally {
      vi.useRealTimers();
    }

    expect(markerFailures).toBe(0);
    expect(store.get()).toEqual(['new']);
    expect(disk.get('k')).toBe('["new"]');
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('retries a transient pending-clear marker write when the clear delete fails', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === 'k') {
        throw new Error('keychain refused');
      }
      disk.delete(key);
    });
    let markerWriteFailures = 1;
    setItemAsync.mockImplementation(async (key: string, value: string) => {
      await Promise.resolve();
      if (key === REGISTRY && markerWriteFailures > 0) {
        markerWriteFailures -= 1;
        throw new Error('keychain refused');
      }
      disk.set(key, value);
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();

    vi.useFakeTimers();
    try {
      store.clear();
      const cleared = store.whenCleared();
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }

    expect(markerWriteFailures).toBe(0);
    expect(disk.get('k')).toBe('true');
    expect(disk.get(REGISTRY)).toBe(registryValue('k'));
    expect(setItemAsync).toHaveBeenCalledTimes(2);
  });

  it('skips pending-clear marker deletes on routine writes once the load confirms no marker', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    deleteItemAsync.mockClear();

    store.set(false);
    await store.whenPersisted();
    await expect(store.setAsync(true)).resolves.toBe(true);

    expect(disk.get('k')).toBe('true');
    expect(store.get()).toBe(true);
    expect(deleteItemAsync).not.toHaveBeenCalledWith(REGISTRY, expect.anything());
    expect(deleteItemAsync).not.toHaveBeenCalled();
  });

  it('does not treat a write as landed when its pending-clear marker cannot be removed', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    // The marker is recorded by a failed clear, the only path that creates it.
    deleteItemAsync.mockRejectedValue(new Error('keychain refused'));
    vi.useFakeTimers();
    try {
      store.clear();
      const cleared = store.whenCleared();
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }
    expect(disk.get(REGISTRY)).toBe(registryValue('k'));
    deleteItemAsync.mockClear();

    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    vi.useFakeTimers();
    try {
      store.set(true);
      const persisted = store.whenPersisted();
      await vi.runAllTimersAsync();
      await persisted;
    } finally {
      setTelemetrySink(null);
      vi.useRealTimers();
    }

    expect(deleteItemAsync).toHaveBeenCalledTimes(4);
    expect(deleteItemAsync).toHaveBeenCalledWith(pendingClearMarkerKey('k'), {
      keychainAccessible: 4,
    });
    expect(store.get()).toBe(false);
    expect(announcingToastError).toHaveBeenCalledWith('Could not save setting');
    expect(events.map(event => event.fingerprint)).toEqual([['secure-store-failure', 'delete']]);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('fails a setAsync pick when its pending-clear marker cannot be removed', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    // The marker is recorded by a failed clear, the only path that creates it.
    deleteItemAsync.mockRejectedValue(new Error('keychain refused'));
    vi.useFakeTimers();
    try {
      store.clear();
      const cleared = store.whenCleared();
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }
    expect(disk.get(REGISTRY)).toBe(registryValue('k'));
    deleteItemAsync.mockClear();

    vi.useFakeTimers();
    try {
      const applying = store.setAsync(true);
      await vi.runAllTimersAsync();
      await expect(applying).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }

    expect(deleteItemAsync).toHaveBeenCalledTimes(4);
    expect(store.get()).toBe(false);
    expect(announcingToastError).toHaveBeenCalledWith('Could not save setting');
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('keeps the marker possible when an earlier marker read sees absence after a failed clear', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const markerRead = Promise.withResolvers<string | null>();
    let markerReadStarted = false;
    getItemAsync.mockImplementation(async (key: string) => {
      const value = disk.get(key) ?? null;
      if (key === REGISTRY && !markerReadStarted) {
        markerReadStarted = true;
        return markerRead.promise;
      }
      await Promise.resolve();
      return value;
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await flushMicrotasks();
    expect(markerReadStarted).toBe(true);

    // The clear fails its key delete and writes the marker while the initial
    // marker read is still out.
    deleteItemAsync.mockRejectedValue(new Error('keychain refused'));
    vi.useFakeTimers();
    try {
      store.clear();
      const cleared = store.whenCleared();
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }
    expect(disk.get(REGISTRY)).toBe(registryValue('k'));

    // The stale marker read reports absence, but the failed clear already
    // recorded the marker, so the tracked possibility must survive it.
    markerRead.resolve(null);
    await store.whenLoaded();

    let markerDeleteAttempts = 0;
    deleteItemAsync.mockImplementation(async (key: string) => {
      if (key === pendingClearMarkerKey('k')) {
        markerDeleteAttempts += 1;
        throw new Error('keychain refused');
      }
      await Promise.resolve();
      disk.delete(key);
    });
    vi.useFakeTimers();
    try {
      store.set(true);
      const persisted = store.whenPersisted();
      await vi.runAllTimersAsync();
      await persisted;
    } finally {
      vi.useRealTimers();
    }

    expect(markerDeleteAttempts).toBe(4);
    expect(store.get()).toBe(false);
    expect(announcingToastError).toHaveBeenCalledWith('Could not save setting');
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('writes the pending-clear marker when delete retries are exhausted while unlocked', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === 'k') {
        throw new Error('keychain refused');
      }
      disk.delete(key);
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    vi.useFakeTimers();
    try {
      store.clear();
      const cleared = store.whenCleared();
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }

    expect(disk.get('k')).toBe('true');
    expect(disk.get(REGISTRY)).toBe(registryValue('k'));
    expect(setItemAsync).toHaveBeenCalledWith(REGISTRY, registryValue('k'), {
      keychainAccessible: 4,
    });

    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      disk.delete(key);
    });
    const create = await importFreshStore();
    const restarted = create<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await restarted.whenLoaded();

    expect(restarted.get()).toBe(false);
    expect(restarted.getIsConfirmed()).toBe(true);
    expect(disk.has('k')).toBe(false);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('retries a clear deletion when the delete and its marker write both fail while unlocked', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    let deleteFailures = 4;
    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === 'k' && deleteFailures > 0) {
        deleteFailures -= 1;
        throw new Error('keychain refused');
      }
      disk.delete(key);
    });
    setItemAsync.mockRejectedValue(new Error('keychain refused'));
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();

    vi.useFakeTimers();
    try {
      store.clear();
      const cleared = store.whenCleared();
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }

    expect(deleteFailures).toBe(0);
    expect(disk.has('k')).toBe(false);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('retries a clear deletion when protected data returns while a marker write fails', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const markerWrite = Promise.withResolvers<undefined>();
    let markerWriteAttempts = 0;
    setItemAsync.mockImplementation(async (key: string, value: string) => {
      if (key === REGISTRY) {
        markerWriteAttempts += 1;
        if (markerWriteAttempts === 1) {
          await markerWrite.promise;
        }
        throw new Error('keychain refused');
      }
      await Promise.resolve();
      disk.set(key, value);
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    setProtectedDataAvailable(false);
    try {
      store.clear();
      const cleared = store.whenCleared();
      await flushMicrotasks();
      expect(setItemAsync).toHaveBeenCalledWith(REGISTRY, registryValue('k'), {
        keychainAccessible: 4,
      });

      vi.useFakeTimers();
      try {
        setProtectedDataAvailable(true);
        markerWrite.resolve(undefined);
        await vi.runAllTimersAsync();
        await cleared;
      } finally {
        vi.useRealTimers();
      }
    } finally {
      markerWrite.resolve(undefined);
      setProtectedDataAvailable(true);
    }

    expect(markerWriteAttempts).toBe(4);
    expect(disk.has('k')).toBe(false);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('retries a locked clear deletion on unlock so the prior value leaves disk in-process', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    setProtectedDataAvailable(false);
    try {
      store.clear();
      await store.whenCleared();

      expect(disk.get('k')).toBe('true');
      expect(disk.get(REGISTRY)).toBe(registryValue('k'));

      setProtectedDataAvailable(true);
      await store.whenCleared();

      expect(disk.has('k')).toBe(false);
      expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('keeps a newer set() value when an unlock retry for a locked clear is pending', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    setProtectedDataAvailable(false);
    const gate = Promise.withResolvers<undefined>();
    try {
      store.clear();
      await store.whenCleared();
      expect(disk.get(REGISTRY)).toBe(registryValue('k'));

      // Hold the per-key chain so the set() write starts only after the unlock,
      // where it must win over the armed clear retry.
      const held = chainSave('k', async () => {
        await gate.promise;
      });

      store.set(false);
      const persisted = store.whenPersisted();
      expect(store.getRequested()).toBe(false);

      setProtectedDataAvailable(true);
      gate.resolve(undefined);
      await held;
      await persisted;
      await store.whenCleared();

      expect(disk.get('k')).toBe('false');
      expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
      expect(store.get()).toBe(false);
      expect(announcingToastError).not.toHaveBeenCalled();
    } finally {
      gate.resolve(undefined);
      setProtectedDataAvailable(true);
    }
  });

  it('keeps a locked clear pending when setAsync is called while protected data is unavailable', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();

    setProtectedDataAvailable(false);
    try {
      store.clear();
      await store.whenCleared();
      expect(disk.get(REGISTRY)).toBe(registryValue('k'));

      await expect(store.setAsync(false)).resolves.toBe(false);
      expect(disk.get('k')).toBe('true');
      expect(disk.get(REGISTRY)).toBe(registryValue('k'));
      expect(setItemAsync).not.toHaveBeenCalledWith('k', 'false');

      setProtectedDataAvailable(true);
      await store.whenCleared();

      expect(disk.has('k')).toBe(false);
      expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('retries a clear deletion when protected data returns while the marker write is in flight', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const markerWrite = Promise.withResolvers<undefined>();
    setItemAsync.mockImplementation(async (key: string, value: string) => {
      await (key === REGISTRY ? markerWrite.promise : Promise.resolve());
      disk.set(key, value);
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(true);

    setProtectedDataAvailable(false);
    try {
      store.clear();
      const cleared = store.whenCleared();
      await flushMicrotasks();
      expect(setItemAsync).toHaveBeenCalledWith(REGISTRY, registryValue('k'), {
        keychainAccessible: 4,
      });
      expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));

      // The keychain returns before the marker write settles, so the failed
      // deletion still has to run in-process rather than only at next launch.
      setProtectedDataAvailable(true);
      markerWrite.resolve(undefined);
      await cleared;
    } finally {
      markerWrite.resolve(undefined);
      setProtectedDataAvailable(true);
    }

    expect(disk.has('k')).toBe(false);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
    expect(deleteItemAsync).toHaveBeenCalledWith('k');
  });

  it('writes the pending-clear marker when a set() races a locked clear failure and keeps the unlock retry', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    const markerWrite = Promise.withResolvers<undefined>();
    setItemAsync.mockImplementation(async (key: string, value: string) => {
      await (key === REGISTRY ? markerWrite.promise : Promise.resolve());
      disk.set(key, value);
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();

    setProtectedDataAvailable(false);
    try {
      store.clear();
      const cleared = store.whenCleared();
      await flushMicrotasks();
      expect(setItemAsync).toHaveBeenCalledWith(REGISTRY, registryValue('k'), {
        keychainAccessible: 4,
      });

      // The set() write fails on the locked keychain before the marker write
      // settles; it must not suppress either the marker or the unlock retry.
      store.set(false);
      markerWrite.resolve(undefined);
      await cleared;
      await store.whenPersisted();

      expect(disk.get('k')).toBe('true');
      expect(disk.get(REGISTRY)).toBe(registryValue('k'));
      expect(announcingToastError).toHaveBeenCalled();

      setProtectedDataAvailable(true);
      await store.whenCleared();

      expect(disk.has('k')).toBe(false);
      expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
    } finally {
      markerWrite.resolve(undefined);
      setProtectedDataAvailable(true);
    }
  });

  it('never merges the prior account value when set() races a pending-clear marker load', async () => {
    const disk = useMemoryDisk({ k: '["old"]', [REGISTRY]: registryValue('k') });
    const store = createSecureStorePreference<string[]>({
      key: 'k',
      defaultValue: [],
      parse: raw => (raw ? (JSON.parse(raw) as string[]) : []),
      serialize: value => JSON.stringify(value),
      mergeOnLoad: (existing, pending) => [...new Set([...existing, ...pending])],
    });

    store.set(['new']);
    await store.whenPersisted();
    await store.whenLoaded();

    expect(store.get()).toEqual(['new']);
    expect(disk.get('k')).toBe('["new"]');
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
    expect(deleteItemAsync).not.toHaveBeenCalledWith('k');
  });

  it('keeps a setAsync() write that races a pending-clear marker load', async () => {
    const disk = useMemoryDisk({ k: '["old"]', [REGISTRY]: registryValue('k') });
    const store = createSecureStorePreference<string[]>({
      key: 'k',
      defaultValue: [],
      parse: raw => (raw ? (JSON.parse(raw) as string[]) : []),
      serialize: value => JSON.stringify(value),
      mergeOnLoad: (existing, pending) => [...new Set([...existing, ...pending])],
    });

    const applying = store.setAsync(['new']);
    await expect(applying).resolves.toBe(true);
    await store.whenLoaded();

    expect(store.get()).toEqual(['new']);
    expect(store.getRequested()).toEqual(['new']);
    expect(disk.get('k')).toBe('["new"]');
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
    expect(deleteItemAsync).not.toHaveBeenCalledWith('k');
  });

  it('removes an active pending-clear marker when a later setAsync() lands', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === 'k') {
        throw new Error('keychain refused');
      }
      disk.delete(key);
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();

    vi.useFakeTimers();
    try {
      store.clear();
      const cleared = store.whenCleared();
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }
    expect(disk.get(REGISTRY)).toBe(registryValue('k'));

    await expect(store.setAsync(false)).resolves.toBe(true);
    expect(disk.get('k')).toBe('false');
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));

    const create = await importFreshStore();
    const restarted = create<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await restarted.whenLoaded();

    expect(restarted.get()).toBe(false);
    expect(restarted.getIsConfirmed()).toBe(true);
    expect(disk.get('k')).toBe('false');
  });

  it('reads the shared pending-clear registry once for N cold-start stores', async () => {
    const keys = ['a', 'k1', 'k2', 'k3', 'k4'];
    const disk = useMemoryDisk({
      a: 'true',
      [REGISTRY]: migratedRegistryValue(...keys),
    });
    const stores = Array.from({ length: 5 }, (_, index) =>
      createSecureStorePreference<boolean>({
        key: index === 0 ? 'a' : `k${index}`,
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      })
    );

    await Promise.all(stores.map(store => store.whenLoaded()));

    expect(getItemAsync.mock.calls.filter(([key]) => key === REGISTRY)).toHaveLength(1);
    expect(getItemAsync).toHaveBeenCalledTimes(stores.length + 1);
    expect(stores[0]?.get()).toBe(true);
    expect(disk.get('a')).toBe('true');
  });

  it('batches first-launch legacy migration into one registry write for N cold-start stores', async () => {
    const keys = ['a', 'k1', 'k2', 'k3', 'k4'];
    const disk = useMemoryDisk({ a: 'true' });
    disk.delete(REGISTRY);
    const stores = Array.from({ length: 5 }, (_, index) =>
      createSecureStorePreference<boolean>({
        key: index === 0 ? 'a' : `k${index}`,
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      })
    );

    await Promise.all(stores.map(store => store.whenLoaded()));

    expect(stores[0]?.get()).toBe(true);
    expect(setItemAsync.mock.calls.filter(([key]) => key === REGISTRY)).toHaveLength(1);
    expect(disk.get(REGISTRY)).toBe(
      JSON.stringify({ v: 2, keys: [], legacyChecked: [...keys].sort() })
    );
    for (const key of keys) {
      expect(
        getItemAsync.mock.calls.filter(([readKey]) => readKey === pendingClearMarkerKey(key))
      ).toHaveLength(1);
    }
    // One shared initial registry read plus one serialized read inside the
    // single batched migration write, instead of one read per key.
    expect(getItemAsync.mock.calls.filter(([readKey]) => readKey === REGISTRY)).toHaveLength(2);
    expect(getItemAsync).toHaveBeenCalledTimes(keys.length * 2 + 2);

    resetPendingClearRegistryCache();
    getItemAsync.mockClear();
    const restartedStores = keys.map(key =>
      createSecureStorePreference<boolean>({
        key,
        defaultValue: false,
        parse: raw => raw === 'true',
        serialize: value => (value ? 'true' : 'false'),
      })
    );
    await Promise.all(restartedStores.map(store => store.whenLoaded()));

    expect(
      getItemAsync.mock.calls
        .map(call => call[0] as string)
        .filter(key => key.startsWith('pending-clear-') && key !== REGISTRY)
    ).toHaveLength(0);
    expect(getItemAsync.mock.calls.filter(([key]) => key === REGISTRY)).toHaveLength(1);
  });

  it('flushes only the enqueuing keys from a mixed first-launch batch', async () => {
    const disk = new Map<string, string>();
    const markerKey = pendingClearMarkerKey('marker');
    const unreadableKey = pendingClearMarkerKey('unreadable');
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === unreadableKey) {
        throw new Error('keychain refused');
      }
      if (key === markerKey) {
        return PENDING_CLEAR_MARKER_VALUE;
      }
      return disk.get(key) ?? null;
    });
    setItemAsync.mockImplementation(async (key: string, value: string) => {
      await Promise.resolve();
      disk.set(key, value);
    });

    setProtectedDataAvailable(false);
    try {
      const [normal, second, marker, unreadable] = await Promise.all([
        readPendingClearRegistryForKey('normal'),
        readPendingClearRegistryForKey('second'),
        readPendingClearRegistryForKey('marker'),
        readPendingClearRegistryForKey('unreadable'),
      ]);

      expect(normal).toEqual({ status: 'value', keys: new Set(), retried: false });
      expect(second).toEqual({ status: 'value', keys: new Set(), retried: false });
      expect(marker.status === 'value' && marker.keys.has('marker')).toBe(true);
      expect(unreadable).toEqual({ status: 'unreadable' });
    } finally {
      setProtectedDataAvailable(true);
    }

    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(disk.get(REGISTRY)).toBe(
      JSON.stringify({ v: 2, keys: [], legacyChecked: ['normal', 'second'] })
    );
  });

  it('leaves legacyChecked unrecorded when the registry is unreadable at flush', async () => {
    const markerKey = pendingClearMarkerKey('k');
    let registryReads = 0;
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === REGISTRY) {
        registryReads += 1;
        return registryReads === 1 ? null : '{not-json';
      }
      return key === markerKey ? null : null;
    });

    await expect(readPendingClearRegistryForKey('k')).resolves.toEqual({
      status: 'value',
      keys: new Set(),
      retried: false,
    });

    expect(registryReads).toBe(2);
    expect(setItemAsync).not.toHaveBeenCalled();
  });

  it('resolves legacy checks when the batched registry write does not land', async () => {
    const markerKey = pendingClearMarkerKey('k');
    getItemAsync.mockImplementation(async () => {
      await Promise.resolve();
      return null;
    });
    setItemAsync.mockRejectedValue(new Error('keychain refused'));

    setProtectedDataAvailable(false);
    try {
      await expect(readPendingClearRegistryForKey('k')).resolves.toEqual({
        status: 'value',
        keys: new Set(),
        retried: false,
      });
    } finally {
      setProtectedDataAvailable(true);
    }

    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(getItemAsync.mock.calls.filter(([key]) => key === REGISTRY)).toHaveLength(2);
    expect(getItemAsync.mock.calls.filter(([key]) => key === markerKey)).toHaveLength(1);
  });

  it('propagates a batch flush rejection to the waiting legacy checker', async () => {
    getItemAsync.mockImplementation(async () => {
      await Promise.resolve();
      return null;
    });
    const flushError = new Error('registry save chain refused');
    const saveSpy = vi.spyOn(saveChain, 'chainSave').mockRejectedValueOnce(flushError);
    try {
      await expect(readPendingClearRegistryForKey('k')).rejects.toBe(flushError);
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('resolves healthy legacy checks while a stalled marker read is still bounded', async () => {
    const disk = useMemoryDisk();
    disk.delete(REGISTRY);
    const stalledMarker = Promise.withResolvers<string | null>();
    const stalledKey = pendingClearMarkerKey('stalled');
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === stalledKey) {
        return stalledMarker.promise;
      }
      await Promise.resolve();
      return disk.get(key) ?? null;
    });

    expect(PENDING_CLEAR_LEGACY_MARKER_READ_TIMEOUT_MS).toBeLessThan(
      PENDING_CLEAR_REGISTRY_IN_FLIGHT_TTL_MS
    );
    vi.useFakeTimers();
    try {
      let healthyResult: Awaited<ReturnType<typeof readPendingClearRegistryForKey>> | undefined =
        undefined;
      let stalledResult: Awaited<ReturnType<typeof readPendingClearRegistryForKey>> | undefined =
        undefined;
      void (async () => {
        stalledResult = await readPendingClearRegistryForKey('stalled');
      })();
      void (async () => {
        healthyResult = await readPendingClearRegistryForKey('healthy');
      })();

      await vi.advanceTimersByTimeAsync(0);
      expect(healthyResult).toEqual({
        status: 'value',
        keys: new Set(),
        retried: false,
      });
      expect(stalledResult).toBeUndefined();
      expect(setItemAsync).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(PENDING_CLEAR_LEGACY_MARKER_READ_TIMEOUT_MS - 1);
      expect(stalledResult).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(stalledResult).toEqual({ status: 'unreadable' });
    } finally {
      vi.useRealTimers();
    }

    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(JSON.parse(disk.get(REGISTRY) ?? 'null')).toEqual({
      v: 2,
      keys: [],
      legacyChecked: ['healthy'],
    });
  });

  it('resolves every stalled legacy marker as unreadable once the per-key bound elapses', async () => {
    const disk = useMemoryDisk();
    disk.delete(REGISTRY);
    const firstMarker = Promise.withResolvers<string | null>();
    const secondMarker = Promise.withResolvers<string | null>();
    const firstKey = pendingClearMarkerKey('first-stalled');
    const secondKey = pendingClearMarkerKey('second-stalled');
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === firstKey) {
        return firstMarker.promise;
      }
      if (key === secondKey) {
        return secondMarker.promise;
      }
      await Promise.resolve();
      return disk.get(key) ?? null;
    });

    vi.useFakeTimers();
    try {
      let firstResult: Awaited<ReturnType<typeof readPendingClearRegistryForKey>> | undefined =
        undefined;
      let secondResult: Awaited<ReturnType<typeof readPendingClearRegistryForKey>> | undefined =
        undefined;
      void (async () => {
        firstResult = await readPendingClearRegistryForKey('first-stalled');
      })();
      void (async () => {
        secondResult = await readPendingClearRegistryForKey('second-stalled');
      })();

      await vi.advanceTimersByTimeAsync(0);
      expect(firstResult).toBeUndefined();
      expect(secondResult).toBeUndefined();

      await vi.advanceTimersByTimeAsync(PENDING_CLEAR_LEGACY_MARKER_READ_TIMEOUT_MS - 1);
      expect(firstResult).toBeUndefined();
      expect(secondResult).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(firstResult).toEqual({ status: 'unreadable' });
      expect(secondResult).toEqual({ status: 'unreadable' });
    } finally {
      vi.useRealTimers();
    }

    expect(setItemAsync).not.toHaveBeenCalled();
  });

  it('does not reject already resolved legacy checks when the batch flush fails', async () => {
    const disk = useMemoryDisk();
    disk.delete(REGISTRY);
    const stalledMarker = Promise.withResolvers<string | null>();
    const stalledKey = pendingClearMarkerKey('stalled');
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === stalledKey) {
        return stalledMarker.promise;
      }
      await Promise.resolve();
      return disk.get(key) ?? null;
    });
    const flushError = new Error('registry save chain refused');
    const saveSpy = vi.spyOn(saveChain, 'chainSave').mockRejectedValueOnce(flushError);
    try {
      const stalled = readPendingClearRegistryForKey('stalled');
      const healthy = readPendingClearRegistryForKey('healthy');

      await expect(healthy).resolves.toEqual({
        status: 'value',
        keys: new Set(),
        retried: false,
      });
      stalledMarker.resolve(null);
      await expect(stalled).rejects.toBe(flushError);
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('batches first-launch marker checks that settle on different turns into one registry write', async () => {
    const disk = useMemoryDisk();
    disk.delete(REGISTRY);
    const slowMarker = Promise.withResolvers<string | null>();
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === pendingClearMarkerKey('slow')) {
        return slowMarker.promise;
      }
      await Promise.resolve();
      return disk.get(key) ?? null;
    });

    const slow = readPendingClearRegistryForKey('slow');
    const fast = readPendingClearRegistryForKey('fast');
    await flushMicrotasks();

    expect(setItemAsync).not.toHaveBeenCalled();
    slowMarker.resolve(null);
    await expect(Promise.all([fast, slow])).resolves.toEqual([
      { status: 'value', keys: new Set(), retried: false },
      { status: 'value', keys: new Set(), retried: false },
    ]);
    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(JSON.parse(disk.get(REGISTRY) ?? 'null')).toEqual({
      v: 2,
      keys: [],
      legacyChecked: ['fast', 'slow'],
    });
  });

  it('checks a legacy marker once and records migration in the shared registry', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    disk.delete(REGISTRY);
    const first = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await first.whenLoaded();

    expect(disk.get(REGISTRY)).toBe(JSON.stringify({ v: 2, keys: [], legacyChecked: ['k'] }));
    expect(
      getItemAsync.mock.calls.filter(([key]) => key === pendingClearMarkerKey('k'))
    ).toHaveLength(1);

    resetPendingClearRegistryCache();
    const callsBeforeReload = getItemAsync.mock.calls.length;
    const second = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await second.whenLoaded();

    expect(getItemAsync.mock.calls.slice(callsBeforeReload).map(([key]) => key)).not.toContain(
      pendingClearMarkerKey('k')
    );
    expect(second.get()).toBe(true);
  });

  it('shares one in-flight registry read and preserves its retried flag', async () => {
    const disk = useMemoryDisk({ [REGISTRY]: registryValue('k') });
    let failures = 1;
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === REGISTRY && failures > 0) {
        failures -= 1;
        throw new Error('keychain refused');
      }
      await Promise.resolve();
      return disk.get(key) ?? null;
    });

    vi.useFakeTimers();
    try {
      const first = readPendingClearRegistry();
      const second = readPendingClearRegistry();
      await vi.runAllTimersAsync();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(getItemAsync).toHaveBeenCalledTimes(2);
      expect(firstResult).toMatchObject({ status: 'value', retried: true });
      expect(secondResult).toMatchObject({ status: 'value', retried: true });
      expect(firstResult.status === 'value' && firstResult.keys.has('k')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache an unreadable registry read so refresh retries it', async () => {
    const disk = useMemoryDisk({ k: 'true' });
    let unreadable = true;
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === REGISTRY && unreadable) {
        throw new Error('marker unreadable');
      }
      return disk.get(key) ?? null;
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    vi.useFakeTimers();
    try {
      const loading = store.whenLoaded();
      await vi.runAllTimersAsync();
      await loading;
      expect(store.get()).toBe(false);
      expect(store.getIsConfirmed()).toBe(false);

      unreadable = false;
      await store.refresh();
      expect(store.get()).toBe(true);
      expect(store.getIsConfirmed()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serializes pending-clear registry updates so concurrent failed clears keep every key', async () => {
    const disk = useMemoryDisk({
      a: 'true',
      b: 'true',
      [REGISTRY]: migratedRegistryValue('a', 'b'),
    });
    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === 'a' || key === 'b') {
        throw new Error('keychain refused');
      }
      disk.delete(key);
    });
    const storeA = createSecureStorePreference<boolean>({
      key: 'a',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    const storeB = createSecureStorePreference<boolean>({
      key: 'b',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await Promise.all([storeA.whenLoaded(), storeB.whenLoaded()]);

    vi.useFakeTimers();
    try {
      storeA.clear();
      storeB.clear();
      const cleared = Promise.all([storeA.whenCleared(), storeB.whenCleared()]);
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }

    expect(JSON.parse(disk.get(REGISTRY) ?? 'null')).toEqual({
      v: 2,
      keys: ['a', 'b'],
      legacyChecked: ['a', 'b'],
    });
  });

  it('preserves other pending-clear keys and the legacy migration state with the last key', async () => {
    const disk = useMemoryDisk({
      a: 'true',
      b: 'true',
      [REGISTRY]: migratedRegistryValue('a', 'b'),
    });
    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (key === 'a' || key === 'b') {
        throw new Error('keychain refused');
      }
      disk.delete(key);
    });
    const storeA = createSecureStorePreference<boolean>({
      key: 'a',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    const storeB = createSecureStorePreference<boolean>({
      key: 'b',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await Promise.all([storeA.whenLoaded(), storeB.whenLoaded()]);

    vi.useFakeTimers();
    try {
      storeA.clear();
      storeB.clear();
      const cleared = Promise.all([storeA.whenCleared(), storeB.whenCleared()]);
      await vi.runAllTimersAsync();
      await cleared;
    } finally {
      vi.useRealTimers();
    }
    expect(JSON.parse(disk.get(REGISTRY) ?? 'null')).toEqual({
      v: 2,
      keys: ['a', 'b'],
      legacyChecked: ['a', 'b'],
    });

    deleteItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      disk.delete(key);
    });
    await expect(storeA.setAsync(false)).resolves.toBe(true);
    expect(disk.get(REGISTRY)).toBe(
      JSON.stringify({ v: 2, keys: ['b'], legacyChecked: ['a', 'b'] })
    );

    await expect(storeB.setAsync(false)).resolves.toBe(true);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('a', 'b'));
  });

  it('expires cached registry snapshots after the TTL', async () => {
    // The cached snapshot records that all legacy keys are migrated.
    useMemoryDisk({ [REGISTRY]: registryValue('a') });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const first = await readPendingClearRegistry();
      expect(first.status === 'value' && first.keys.has('a')).toBe(true);
      await readPendingClearRegistry();
      expect(getItemAsync).toHaveBeenCalledTimes(1);

      vi.setSystemTime(1_000_000 + PENDING_CLEAR_REGISTRY_CACHE_TTL_MS + 1);
      await readPendingClearRegistry();
      expect(getItemAsync).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache a registry snapshot with more keys than the cache bound', async () => {
    const keys = Array.from(
      { length: PENDING_CLEAR_REGISTRY_MAX_CACHED_KEYS + 1 },
      (_, index) => `key-${index}`
    );
    useMemoryDisk({ [REGISTRY]: registryValue(...keys) });

    const first = await readPendingClearRegistry();
    expect(first.status === 'value' && first.keys.size === keys.length).toBe(true);
    await readPendingClearRegistry();
    expect(getItemAsync).toHaveBeenCalledTimes(2);
  });

  it('does not let a stale in-flight registry read overwrite a newer mutation', async () => {
    const disk = useMemoryDisk();
    const staleRead = Promise.withResolvers<string | null>();
    let registryReads = 0;
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === REGISTRY) {
        registryReads += 1;
        if (registryReads === 1) {
          return staleRead.promise;
        }
      }
      await Promise.resolve();
      return disk.get(key) ?? null;
    });

    const stale = readPendingClearRegistry();
    await expect(addPendingClearKey('k')).resolves.toBe(true);
    expect(disk.get(REGISTRY)).toBe(registryValue('k'));

    staleRead.resolve(null);
    const staleResult = await stale;
    expect(staleResult.status === 'value' && staleResult.keys.size === 0).toBe(true);

    const fresh = await readPendingClearRegistry();
    expect(fresh.status === 'value' && fresh.keys.has('k')).toBe(true);
    expect(registryReads).toBe(2);
  });

  it('keeps the default marker value for legacy pending-clear marker callers', async () => {
    const disk = useMemoryDisk();

    await expect(writePendingClearMarker('legacy-marker')).resolves.toBe(true);
    expect(disk.get('legacy-marker')).toBe('1');
    await expect(readPendingClearMarker('legacy-marker')).resolves.toMatchObject({
      status: 'value',
      value: '1',
    });
    await expect(deletePendingClearMarker('legacy-marker')).resolves.toBe(true);
    expect(disk.has('legacy-marker')).toBe(false);
  });

  it('honors and cleans a legacy per-key pending-clear marker on load', async () => {
    // The marker is checked before trusting the absent shared registry.
    const legacyKey = pendingClearMarkerKey('k');
    const disk = useMemoryDisk({ k: 'true', [legacyKey]: '1' });
    disk.delete(REGISTRY);
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    await store.whenLoaded();

    expect(store.get()).toBe(false);
    expect(store.getIsConfirmed()).toBe(true);
    expect(disk.has('k')).toBe(false);
    expect(disk.has(REGISTRY)).toBe(false);
    expect(disk.has(legacyKey)).toBe(false);
  });

  it('cleans a legacy pending-clear marker when removing its registry key', async () => {
    const legacyKey = pendingClearMarkerKey('k');
    const disk = useMemoryDisk({ [REGISTRY]: registryValue('k'), [legacyKey]: '1' });

    await expect(removePendingClearKey('k')).resolves.toBe(true);

    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
    expect(disk.has(legacyKey)).toBe(false);
  });

  it('honors a legacy marker when an existing registry predates legacyChecked', async () => {
    const legacyKey = pendingClearMarkerKey('k');
    const disk = useMemoryDisk({
      k: 'true',
      [legacyKey]: '1',
      [REGISTRY]: JSON.stringify({ v: 2, keys: [] }),
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    await store.whenLoaded();

    expect(store.get()).toBe(false);
    expect(store.getIsConfirmed()).toBe(true);
    expect(disk.has('k')).toBe(false);
    expect(disk.has(legacyKey)).toBe(false);
  });

  it('records legacyChecked when loading against an existing registry without it', async () => {
    const disk = useMemoryDisk({
      k: 'true',
      [REGISTRY]: JSON.stringify({ v: 2, keys: [] }),
    });
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });

    await store.whenLoaded();

    expect(store.get()).toBe(true);
    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));
  });

  it('keeps legacyChecked after removing the last pending-clear key and skips the marker next launch', async () => {
    const disk = useMemoryDisk({ k: 'true', [REGISTRY]: registryValue('k') });

    await expect(removePendingClearKey('k')).resolves.toBe(true);

    expect(disk.get(REGISTRY)).toBe(migratedRegistryValue('k'));

    resetPendingClearRegistryCache();
    getItemAsync.mockClear();
    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();

    expect(
      getItemAsync.mock.calls.filter(([key]) => key === pendingClearMarkerKey('k'))
    ).toHaveLength(0);
    expect(store.get()).toBe(true);
  });

  it.each([
    '{',
    'null',
    '"text"',
    '[]',
    JSON.stringify({ v: 3, keys: [] }),
    JSON.stringify({ v: 2, keys: ['k', 7] }),
  ])('fails closed on malformed or unsupported registry payload %s', async payload => {
    const disk = useMemoryDisk({ [REGISTRY]: payload, k: 'true' });

    await expect(readPendingClearRegistry()).resolves.toEqual({ status: 'unreadable' });

    const store = createSecureStorePreference<boolean>({
      key: 'k',
      defaultValue: false,
      parse: raw => raw === 'true',
      serialize: value => (value ? 'true' : 'false'),
    });
    await store.whenLoaded();
    expect(store.get()).toBe(false);
    expect(store.getIsConfirmed()).toBe(false);

    await expect(addPendingClearKey('other')).resolves.toBe(false);
    expect(disk.get(REGISTRY)).toBe(payload);
  });

  it('expires a stalled in-flight registry read so a later load starts fresh', async () => {
    const disk = useMemoryDisk({ [REGISTRY]: registryValue('k') });
    const stalled = Promise.withResolvers<string | null>();
    let registryReads = 0;
    getItemAsync.mockImplementation(async (key: string) => {
      if (key === REGISTRY) {
        registryReads += 1;
        if (registryReads === 1) {
          return stalled.promise;
        }
      }
      await Promise.resolve();
      return disk.get(key) ?? null;
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const first = readPendingClearRegistry();
      vi.setSystemTime(1_000_000 + PENDING_CLEAR_REGISTRY_IN_FLIGHT_TTL_MS + 1);
      const secondResult = await readPendingClearRegistry();

      expect(secondResult.status === 'value' && secondResult.keys.has('k')).toBe(true);
      expect(registryReads).toBe(2);

      stalled.resolve(null);
      const firstResult = await first;
      expect(firstResult.status === 'value' && firstResult.keys.size === 0).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
