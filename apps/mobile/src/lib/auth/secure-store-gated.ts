/* eslint-disable max-lines -- the gated store, its class marker cache and per-key queues share one store contract */
import { type StoredValueRead } from '@/lib/auth/secure-store-value';
import { subscribeToProtectedDataChange } from '@/lib/protected-data';
import {
  ACTIVE_USER_ID_KEY,
  APP_UNLOCK_ENABLED_KEY,
  LIVE_ACTIVITY_KEY,
  ORGANIZATION_STORAGE_KEY,
} from '@/lib/storage-keys';
import { reportSecureStoreFailure } from '@/lib/telemetry/secure-store-events';

/**
 * Gated SecureStore calls on a store the caller resolves, and the store the
 * widget and glanceable scope items live in.
 *
 * `lib/auth/secure-store-value` applies this same policy to the native module,
 * but it imports `expo-secure-store` at module load, and the modules that own
 * their store (the glanceable mirrors, the session-card scope records) are
 * imported by pure suites that must not load that graph. They hand their own
 * accessor to this module instead, so their calls still pass the one report: a
 * failure that is not a keychain refusal is filed once, named by the operation
 * that failed, and a refusal leaves a breadcrumb.
 *
 * These items are not credentials. They carry counts, statuses, timestamps and
 * an opaque scope key, and a push or a background task mirrors them while the
 * phone is locked, so `widgetSecureStore` writes them
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` instead of the `WHEN_UNLOCKED` class
 * expo-secure-store defaults to. That class is readable while locked once the
 * device has been unlocked after boot, so the calls below are attempted in the
 * background rather than skipped; only a refusal before that first unlock
 * fails.
 *
 * A read is still never proof of absence: iOS can answer `null` for an item it
 * will not hand over, the cached protected-data state cannot be trusted to
 * notice the phone locking while the app was suspended, and an item still on the
 * default class answers `null` on a locked device even while a class-bearing item
 * answers. The proof is the upgrade marker instead
 * ({@link WIDGET_STORE_CLASS_MARKER}): it is written with the class and only
 * after every item, so its presence means each of them carries the class and the
 * keychain is open for it. Only then is a `null` an absent record; before it
 * lands, every absence reads as unreadable.
 *
 * The bearer tokens never reach this module. They keep
 * `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (`credentials.ts`), which a locked device
 * cannot read, and the credential reads keep their own guard.
 *
 * The accessor runs inside the call rather than at the caller. Those modules
 * resolve their store lazily, so resolving it can itself fail, and a mirror
 * write that is never awaited must not reject: both the resolution and the call
 * land in the same catch.
 */

/** The `expo-secure-store` options these calls build; only a write carries one. */
type GatedStoreOptions = { keychainAccessible?: number };

/**
 * Every key written or upgraded with the widget store's
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` class, in the widget upgrade's order.
 * `lib/auth/account-metadata-write` writes them with the class, and
 * `lib/glanceable/widget-store` upgrades every item once.
 */
export const LOCK_READABLE_KEYS = [
  APP_UNLOCK_ENABLED_KEY,
  LIVE_ACTIVITY_KEY,
  ACTIVE_USER_ID_KEY,
  ORGANIZATION_STORAGE_KEY,
] as const;

/** Lookup set for {@link LOCK_READABLE_KEYS}. */
export const LOCK_READABLE_KEY_SET: ReadonlySet<string> = new Set(LOCK_READABLE_KEYS);

/**
 * Written with the class, after every item; its presence is what makes a `null`
 * mean "absent". Bump the value whenever a new item joins the upgrade, so an
 * earlier marker cannot vouch for an item it never covered.
 */
export const WIDGET_STORE_CLASS_MARKER = {
  key: 'widget-store-accessibility',
  value: 'after-first-unlock-v4',
} as const;

/**
 * The item the upgrade writes with expo-secure-store's default class to prove the
 * device is unlocked right now. A `WHEN_UNLOCKED` write is refused while the
 * device is locked (`SecureStoreModule.swift`: `setValueWithKeyAsync` throws for
 * every status but success and duplicate), so a successful write is the one
 * positive answer to "may I read a not-yet-upgraded item's absence as absent?".
 */
export const WIDGET_STORE_UNLOCK_CANARY = {
  key: 'widget-store-unlock-canary',
  value: 'unlocked',
} as const;

/** The read half of a store; a caller that only reads can supply exactly that. */
export type GatedReadStore = {
  getItemAsync(key: string, options?: GatedStoreOptions): Promise<string | null>;
};

/** The SecureStore surface a caller supplies; the native module satisfies it. */
export type GatedSecureStore = GatedReadStore & {
  setItemAsync(key: string, value: string, options?: GatedStoreOptions): Promise<void>;
};

/**
 * The native module plus the constants it resolves at load.
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` is one of them; Android's module declares
 * none, and the class does not exist there, so an absent value is ignored by the
 * write instead of changing what Android stores.
 */
export type NativeWidgetStore = GatedSecureStore & {
  readonly AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY?: number;
};

/** The write+delete SecureStore surface a caller supplies; the native module satisfies it. */
export type GatedDeletableSecureStore = GatedSecureStore & {
  deleteItemAsync(key: string): Promise<void>;
};

/**
 * The native module plus the constants it resolves at load, including delete.
 * `deleteItemAsync` carries no class option, so a delete removes the item of
 * either class.
 */
export type NativeDeletableWidgetStore = NativeWidgetStore & {
  deleteItemAsync(key: string): Promise<void>;
};

// Wrappers built around one native module resolve to that module, so repeated
// `widgetSecureStore()` calls share one cache entry while distinct stores stay
// isolated.
const storeIdentities = new WeakMap<GatedReadStore, GatedReadStore>();

function unwrappedStoreIdentity(store: GatedReadStore): GatedReadStore {
  return storeIdentities.get(store) ?? store;
}

/**
 * Bind the widget accessibility to a store. Every write lands
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, which an unlocked-once device hands
 * back while it is locked, so a background push can read the record it mirrors.
 * An overwrite carries the class too: expo-secure-store keeps an existing item's
 * class only when the option is omitted, so the same call upgrades a record an
 * earlier release wrote `WHEN_UNLOCKED`.
 *
 * A read passes no class: it filters by key and service, never by accessibility.
 */
export function withWidgetAccessibility(store: NativeWidgetStore): GatedSecureStore {
  const options: GatedStoreOptions = {
    keychainAccessible: store.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  };
  const gated: GatedSecureStore = {
    getItemAsync: key => store.getItemAsync(key),
    setItemAsync: (key, value) => store.setItemAsync(key, value, options),
  };
  storeIdentities.set(gated, store);
  return gated;
}

/** The widget and glanceable scope store, as the app resolves it for real. */
export function widgetSecureStore(): GatedSecureStore {
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- headless-safe lazy native load: the pure suites that import this module must not load expo-modules-core
  return withWidgetAccessibility(require('expo-secure-store') as NativeWidgetStore);
}

/** The widget store with delete, for mirrors that also clear their record. */
export function widgetDeletableSecureStore(): GatedDeletableSecureStore {
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- headless-safe lazy native load: the pure suites that import this module must not load expo-modules-core
  const native = require('expo-secure-store') as NativeDeletableWidgetStore;
  const gated: GatedDeletableSecureStore = {
    ...withWidgetAccessibility(native),
    deleteItemAsync: key => native.deleteItemAsync(key),
  };
  storeIdentities.set(gated, native);
  return gated;
}

/**
 * The same keychain written with expo-secure-store's default `WHEN_UNLOCKED`
 * class. Only the upgrade's canary uses it: that class cannot be written while
 * the device is locked, which makes a successful write the proof that a `null`
 * from a not-yet-upgraded item is an absence rather than a locked read.
 */
export function widgetStoreDefaultClass(): GatedSecureStore {
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- headless-safe lazy native load: the pure suites that import this module must not load expo-modules-core
  return require('expo-secure-store') as GatedSecureStore;
}

/** `true` only when a default-class write lands right now, so the device is unlocked. */
async function deviceIsUnlocked(resolveStore: () => GatedSecureStore): Promise<boolean> {
  try {
    await resolveStore().setItemAsync(
      WIDGET_STORE_UNLOCK_CANARY.key,
      WIDGET_STORE_UNLOCK_CANARY.value
    );
    return true;
  } catch (error) {
    reportSecureStoreFailure('write', error);
    return false;
  }
}

const MARKER_CACHE_TTL_MS = 30_000;
// Bound a single-flight marker check so a stalled keychain read cannot hold
// later absence checks until an unrelated invalidation.
const MARKER_CHECK_IN_FLIGHT_TTL_MS = 10_000;

type MarkerCheckResult = { readonly applied: boolean; readonly failed: boolean };

type MarkerFlight = {
  promise: Promise<MarkerCheckResult>;
  readonly generation: number;
  readonly startedAt: number;
};

let markerCache: { readonly store: GatedReadStore; readonly expiresAt: number } | null = null;
let markerCacheGeneration = 0;
let markerChecksInFlight = new WeakMap<GatedReadStore, MarkerFlight>();
const markerAppliedListeners = new Set<() => void>();

/** Calls `listener` when the widget-store upgrade marker lands, so readers that
 *  treated an absence as unreadable can confirm it now. */
export function subscribeToWidgetStoreClassApplied(listener: () => void): () => void {
  markerAppliedListeners.add(listener);
  return () => {
    markerAppliedListeners.delete(listener);
  };
}

function notifyMarkerApplied(): void {
  const notified = [...markerAppliedListeners];
  for (const listener of notified) {
    listener();
  }
}

function isMarkerFlightExpired(flight: MarkerFlight, now: number): boolean {
  return now < flight.startedAt || now - flight.startedAt >= MARKER_CHECK_IN_FLIGHT_TTL_MS;
}

function invalidateMarkerCache(): void {
  markerCacheGeneration += 1;
  markerCache = null;
  markerChecksInFlight = new WeakMap<GatedReadStore, MarkerFlight>();
}

/** Test-only: drop the positive marker cache so a case starts cold. */
export function _resetWidgetStoreClassCacheForTests(): void {
  invalidateMarkerCache();
}

subscribeToProtectedDataChange(() => {
  invalidateMarkerCache();
});

async function checkMarker(
  store: GatedReadStore,
  identity: GatedReadStore,
  generation: number
): Promise<MarkerCheckResult> {
  try {
    const marker = await store.getItemAsync(WIDGET_STORE_CLASS_MARKER.key);
    const applied = marker === WIDGET_STORE_CLASS_MARKER.value;
    if (applied && generation === markerCacheGeneration) {
      markerCache = { store: identity, expiresAt: Date.now() + MARKER_CACHE_TTL_MS };
    }
    return { applied, failed: false };
  } catch (error) {
    invalidateMarkerCache();
    reportSecureStoreFailure('read', error);
    return { applied: false, failed: true };
  }
}

/**
 * `true` only when the upgrade marker reads back, which means every item in the
 * widget store carries the class and the keychain is open for it. A closed
 * keychain cannot prove absence, and neither can an install the upgrade has not
 * finished: a record still on expo-secure-store's default class answers `null`
 * on a locked device, so the class is what makes a `null` mean "absent".
 *
 * A positive answer is cached for one bounded TTL keyed by the unwrapped store,
 * and concurrent checks for the same store share one keychain read; a negative
 * or failed check is never cached across sequential calls.
 */
function resolveMarkerStore(resolveStore: () => GatedReadStore): GatedReadStore | null {
  try {
    return resolveStore();
  } catch (error) {
    invalidateMarkerCache();
    reportSecureStoreFailure('read', error);
    return null;
  }
}

export async function widgetStoreClassApplied(
  resolveStore: () => GatedReadStore
): Promise<boolean> {
  const store = resolveMarkerStore(resolveStore);
  if (store === null) {
    return false;
  }
  const identity = unwrappedStoreIdentity(store);
  if (markerCache !== null) {
    if (markerCache.store === identity && markerCache.expiresAt > Date.now()) {
      return true;
    }
    if (markerCache.store === identity || markerCache.expiresAt <= Date.now()) {
      markerCache = null;
    }
  }
  const now = Date.now();
  const existing = markerChecksInFlight.get(identity);
  if (existing !== undefined) {
    if (!isMarkerFlightExpired(existing, now)) {
      const outcome = await existing.promise;
      if (outcome.failed) {
        return false;
      }
      if (existing.generation === markerCacheGeneration) {
        return outcome.applied;
      }
      return widgetStoreClassApplied(resolveStore);
    }
    // Fence the expired flight so its late result cannot repopulate the cache,
    // and let callers still awaiting it retry against the fresh check.
    invalidateMarkerCache();
  }
  const generation = markerCacheGeneration;
  const flight: MarkerFlight = {
    promise: Promise.resolve({ applied: false, failed: false }),
    generation,
    startedAt: now,
  };
  const promise: Promise<MarkerCheckResult> = (async () => {
    try {
      return await checkMarker(store, identity, generation);
    } finally {
      if (markerChecksInFlight.get(identity) === flight) {
        markerChecksInFlight.delete(identity);
      }
    }
  })();
  flight.promise = promise;
  markerChecksInFlight.set(identity, flight);
  const outcome = await promise;
  if (outcome.failed) {
    return false;
  }
  if (generation === markerCacheGeneration) {
    return outcome.applied;
  }
  return widgetStoreClassApplied(resolveStore);
}

// One queue per key, shared by every writer and by the class upgrade. A publish
// runs while a background push can be mirroring the same key, so a write and a
// rewrite have to land whole and in order.
const queues = new Map<string, Promise<unknown>>();

function trackQueue<T>(key: string, next: Promise<T>): Promise<T> {
  const done = Promise.withResolvers<undefined>();
  queues.set(key, done.promise);
  void (async () => {
    try {
      await next;
    } catch {
      // The caller observes the failure through `next`.
    } finally {
      if (queues.get(key) === done.promise) {
        queues.delete(key);
      }
      done.resolve(undefined);
    }
  })();
  return next;
}

async function runTask<T>(task: () => Promise<T>): Promise<T> {
  const result = await task();
  return result;
}

function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key);
  if (previous === undefined) {
    // Start the first operation synchronously, so a mirror write begins before
    // its caller returns; only a queued operation waits behind its predecessor.
    return trackQueue(key, runTask(task));
  }
  return trackQueue(
    key,
    (async () => {
      await previous;
      return task();
    })()
  );
}

async function setGatedValue(
  resolveStore: () => GatedSecureStore,
  key: string,
  value: string
): Promise<boolean> {
  const isMarker = key === WIDGET_STORE_CLASS_MARKER.key;
  if (isMarker) {
    invalidateMarkerCache();
  }
  try {
    await resolveStore().setItemAsync(key, value);
    if (isMarker) {
      notifyMarkerApplied();
    }
    return true;
  } catch (error) {
    reportSecureStoreFailure('write', error);
    return false;
  } finally {
    if (isMarker) {
      invalidateMarkerCache();
    }
  }
}

/**
 * Read for a read-modify-write: `'unreadable'` when the value cannot be taken
 * at face value, so the caller never persists a record derived from a value it
 * never read. That covers a failed read and — the one that matters for a
 * surface — a `null` the class upgrade does not yet vouch for.
 */
export async function readGatedValueForUpdate(
  resolveStore: () => GatedReadStore,
  key: string,
  classApplied: () => Promise<boolean> = () => widgetStoreClassApplied(resolveStore)
): Promise<StoredValueRead> {
  try {
    const value = await resolveStore().getItemAsync(key);
    if (value === null && !(await classApplied())) {
      return { status: 'unreadable' };
    }
    return { status: 'value', value };
  } catch (error) {
    invalidateMarkerCache();
    reportSecureStoreFailure('read', error);
    return { status: 'unreadable' };
  }
}

/**
 * Read for the upgrade only: a successful read is the item's contents, `null`
 * included, and only a rejection is unreadable. The upgrade runs in the
 * foreground, and a device that cannot read a legacy item cannot write its
 * marker either, so the marker still gates every absence read outside it.
 */
async function readGatedValueRaw(
  resolveStore: () => GatedReadStore,
  key: string
): Promise<StoredValueRead> {
  try {
    return { status: 'value', value: await resolveStore().getItemAsync(key) };
  } catch (error) {
    invalidateMarkerCache();
    reportSecureStoreFailure('read', error);
    return { status: 'unreadable' };
  }
}

/**
 * Total write: `false` when the write failed. A mirror's in-memory value is
 * authoritative, so a failed write costs the next restore rather than the
 * caller's operation.
 */
export function writeGatedValue(
  resolveStore: () => GatedSecureStore,
  key: string,
  value: string
): Promise<boolean> {
  return serialized(key, () => setGatedValue(resolveStore, key, value));
}

async function deleteGatedValueRaw(
  resolveStore: () => GatedDeletableSecureStore,
  key: string
): Promise<boolean> {
  const isMarker = key === WIDGET_STORE_CLASS_MARKER.key;
  if (isMarker) {
    invalidateMarkerCache();
  }
  try {
    await resolveStore().deleteItemAsync(key);
    return true;
  } catch (error) {
    reportSecureStoreFailure('delete', error);
    return false;
  } finally {
    if (isMarker) {
      invalidateMarkerCache();
    }
  }
}

/**
 * Total delete: `false` when the delete failed, in the same per-key queue as
 * writes and the class upgrade.
 */
export function deleteGatedValue(
  resolveStore: () => GatedDeletableSecureStore,
  key: string
): Promise<boolean> {
  return serialized(key, () => deleteGatedValueRaw(resolveStore, key));
}

/** Test-only helper: forget one key's queue, as a fresh process would. */
export function _resetGatedValueQueueForTests(key: string): void {
  queues.delete(key);
}

/**
 * Rewrite one item with the store's class, keeping the value it holds, inside
 * the key's queue.
 *
 * The read and the write are one queue step, so the upgrade can never overwrite
 * a newer value: a write ordered before it is the value it reads and repeats,
 * and a write ordered after it wins. An empty read counts as done only when a
 * default-class canary write proves the device is unlocked — an item the upgrade
 * has not rewritten yet can answer `null` while locked, and the marker must never
 * claim such an item was upgraded. A refused canary or write reads as `false`,
 * so the caller stops without recording the upgrade.
 */
export function upgradeGatedValue(
  resolveStore: () => GatedSecureStore,
  key: string,
  resolveDefaultClassStore: () => GatedSecureStore = widgetStoreDefaultClass
): Promise<boolean> {
  return serialized(key, async () => {
    const stored = await readGatedValueRaw(resolveStore, key);
    if (stored.status === 'unreadable') {
      return false;
    }
    if (stored.value === null) {
      return deviceIsUnlocked(resolveDefaultClassStore);
    }
    return setGatedValue(resolveStore, key, stored.value);
  });
}
