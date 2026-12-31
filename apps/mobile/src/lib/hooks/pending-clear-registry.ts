import {
  deletePendingClearMarker,
  PENDING_CLEAR_MARKER_VALUE,
  readPendingClearMarker,
  writePendingClearMarker,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { PENDING_CLEAR_REGISTRY_KEY, pendingClearMarkerKey } from '@/lib/storage-keys';

/** Version of the JSON payload stored under `PENDING_CLEAR_REGISTRY_KEY`. */
const PENDING_CLEAR_REGISTRY_VERSION = 2;
/** How long a readable registry snapshot may be reused before re-reading disk. */
export const PENDING_CLEAR_REGISTRY_CACHE_TTL_MS = 30_000;
/** Maximum pending-clear keys kept in the in-memory cache. */
export const PENDING_CLEAR_REGISTRY_MAX_CACHED_KEYS = 64;
/**
 * Bound one shared in-flight registry read so a stalled keychain call cannot
 * pin every preference load to the same unresolved promise.
 */
export const PENDING_CLEAR_REGISTRY_IN_FLIGHT_TTL_MS = 10_000;

/**
 * The outcome of reading the pending-clear registry. `retried` records whether
 * a refusal delayed the answer past a backoff, because a later attempt is no
 * longer guaranteed to predate a mutation that removed a marker.
 */
type PendingClearRegistryRead =
  | {
      readonly status: 'value';
      readonly keys: ReadonlySet<string>;
      readonly retried: boolean;
    }
  | { readonly status: 'unreadable' };

type RegistryCacheEntry = {
  readonly keys: ReadonlySet<string>;
  readonly expiresAt: number;
};

type RegistryInFlightRead = {
  readonly epoch: number;
  readonly startedAt: number;
  readonly promise: Promise<PendingClearRegistryRead>;
};

let cache: RegistryCacheEntry | undefined = undefined;
let inFlight: RegistryInFlightRead | undefined = undefined;
/**
 * Bumped whenever the cached snapshot is invalidated or replaced, so an older
 * in-flight read cannot cache a snapshot that predates a mutation.
 */
let epoch = 0;

function serializeRegistry(keys: ReadonlySet<string>): string {
  return JSON.stringify({
    v: PENDING_CLEAR_REGISTRY_VERSION,
    keys: [...keys].sort(),
  });
}

function parseRegistry(raw: string | null): ReadonlySet<string> | undefined {
  if (raw === null) {
    return new Set();
  }
  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SecureStore JSON is decoded at this boundary; a non-object payload carries no recorded keys
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }
  const record = parsed as { readonly v?: unknown; readonly keys?: unknown };
  if (
    (record.v !== 1 && record.v !== PENDING_CLEAR_REGISTRY_VERSION) ||
    !Array.isArray(record.keys)
  ) {
    return undefined;
  }
  const keys = new Set<string>();
  for (const key of record.keys) {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- each decoded keys entry is validated as a string at this boundary
    if (typeof key !== 'string') {
      return undefined;
    }
    keys.add(key);
  }
  return keys;
}

function cacheIfBounded(keys: ReadonlySet<string>): void {
  cache =
    keys.size <= PENDING_CLEAR_REGISTRY_MAX_CACHED_KEYS
      ? { keys, expiresAt: Date.now() + PENDING_CLEAR_REGISTRY_CACHE_TTL_MS }
      : undefined;
}

/** Invalidates the in-memory registry cache and any stale in-flight read. */
export function resetPendingClearRegistryCache(): void {
  epoch += 1;
  cache = undefined;
  inFlight = undefined;
}

function beginMutation(): void {
  epoch += 1;
  cache = undefined;
  inFlight = undefined;
}

function commitMutation(keys: ReadonlySet<string>): void {
  epoch += 1;
  inFlight = undefined;
  cacheIfBounded(keys);
}

function isInFlightExpired(entry: RegistryInFlightRead, now: number): boolean {
  return now < entry.startedAt || now - entry.startedAt >= PENDING_CLEAR_REGISTRY_IN_FLIGHT_TTL_MS;
}

async function readRegistrySnapshot(
  startedEpoch: number,
  stillCurrent: () => boolean = () => true
): Promise<PendingClearRegistryRead> {
  const result = await readPendingClearMarker(PENDING_CLEAR_REGISTRY_KEY);
  if (result.status === 'unreadable') {
    return { status: 'unreadable' };
  }
  const keys = parseRegistry(result.value);
  if (keys === undefined) {
    return { status: 'unreadable' };
  }
  if (startedEpoch === epoch && stillCurrent()) {
    cacheIfBounded(keys);
  }
  return { status: 'value', keys, retried: result.retried };
}

/**
 * Reads the shared pending-clear registry. Concurrent callers share one
 * SecureStore read, readable snapshots are cached for a bounded TTL, and an
 * unreadable registry is never cached so later attempts fail closed again.
 */
export function readPendingClearRegistry(): Promise<PendingClearRegistryRead> {
  if (cache !== undefined) {
    if (Date.now() < cache.expiresAt) {
      return Promise.resolve({ status: 'value', keys: cache.keys, retried: false });
    }
    cache = undefined;
  }
  const now = Date.now();
  if (inFlight?.epoch === epoch && !isInFlightExpired(inFlight, now)) {
    return inFlight.promise;
  }
  const startedEpoch = epoch;
  let entry: RegistryInFlightRead | undefined = undefined;
  const promise = readRegistrySnapshot(
    startedEpoch,
    () => entry !== undefined && inFlight === entry
  );
  entry = { epoch: startedEpoch, startedAt: now, promise };
  const activeEntry = entry;
  inFlight = activeEntry;
  void (async () => {
    try {
      await promise;
    } finally {
      if (inFlight === activeEntry) {
        inFlight = undefined;
      }
    }
  })();
  return promise;
}

/**
 * Reads the shared registry for one preference key, also checking the legacy
 * per-key marker from earlier releases before trusting an absent registry
 * entry. A legacy marker is reported as pending so the load path removes the
 * stale value and then clears the legacy item with its registry entry.
 */
export async function readPendingClearRegistryForKey(
  key: string
): Promise<PendingClearRegistryRead> {
  // Start the legacy check alongside the shared read so both snapshots predate
  // any set() that lands while the value read is in flight.
  const [registry, legacy] = await Promise.all([
    readPendingClearRegistry(),
    readPendingClearMarker(pendingClearMarkerKey(key)),
  ]);
  if (registry.status === 'unreadable' || registry.keys.has(key)) {
    return registry;
  }
  if (legacy.status === 'unreadable') {
    return { status: 'unreadable' };
  }
  const retried = registry.retried || legacy.retried;
  if (legacy.value !== PENDING_CLEAR_MARKER_VALUE) {
    return { status: 'value', keys: registry.keys, retried };
  }
  return { status: 'value', keys: new Set([...registry.keys, key]), retried };
}

/**
 * Records `key` as pending clear. Reads and writes are serialized through the
 * registry's save chain so concurrent failed clears from multiple stores never
 * overwrite each other's keys.
 */
export function addPendingClearKey(key: string): Promise<boolean> {
  return chainSave(PENDING_CLEAR_REGISTRY_KEY, async () => {
    beginMutation();
    const current = await readRegistrySnapshot(epoch);
    if (current.status === 'unreadable') {
      return false;
    }
    if (current.keys.has(key)) {
      commitMutation(current.keys);
      return true;
    }
    const keys = new Set([...current.keys, key]);
    if (!(await writePendingClearMarker(PENDING_CLEAR_REGISTRY_KEY, serializeRegistry(keys)))) {
      return false;
    }
    commitMutation(keys);
    return true;
  });
}

/**
 * Removes `key` from the pending-clear registry, preserving every other key.
 * Removing the last key deletes the registry item from SecureStore.
 */
export function removePendingClearKey(key: string): Promise<boolean> {
  return chainSave(PENDING_CLEAR_REGISTRY_KEY, async () => {
    beginMutation();
    const current = await readRegistrySnapshot(epoch);
    if (current.status === 'unreadable') {
      return false;
    }
    if (!current.keys.has(key)) {
      commitMutation(current.keys);
      return deletePendingClearMarker(pendingClearMarkerKey(key));
    }
    const keys = new Set(current.keys);
    keys.delete(key);
    const landed =
      keys.size === 0
        ? await deletePendingClearMarker(PENDING_CLEAR_REGISTRY_KEY)
        : await writePendingClearMarker(PENDING_CLEAR_REGISTRY_KEY, serializeRegistry(keys));
    if (!landed) {
      return false;
    }
    commitMutation(keys);
    return deletePendingClearMarker(pendingClearMarkerKey(key));
  });
}
