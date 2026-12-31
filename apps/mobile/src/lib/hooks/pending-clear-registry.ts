/* eslint-disable max-lines -- the shared pending-clear registry owns snapshot caching, legacy marker batching, and serialized mutations together */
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

/**
 * Internal snapshot also carries which keys have completed the one-time
 * legacy per-key marker check. A registry written before that bookkeeping
 * existed has an empty checked set, so each key is still checked once.
 */
type RegistrySnapshot =
  | {
      readonly status: 'value';
      readonly keys: ReadonlySet<string>;
      readonly retried: boolean;
      readonly legacyChecked: ReadonlySet<string>;
      readonly stale?: boolean;
    }
  | { readonly status: 'unreadable' };

type RegistryCacheEntry = {
  readonly keys: ReadonlySet<string>;
  readonly legacyChecked: ReadonlySet<string>;
  readonly expiresAt: number;
};

type RegistryInFlightRead = {
  readonly epoch: number;
  readonly startedAt: number;
  readonly promise: Promise<RegistrySnapshot>;
};

let cache: RegistryCacheEntry | undefined = undefined;
let inFlight: RegistryInFlightRead | undefined = undefined;
/**
 * Bumped whenever the cached snapshot is invalidated or replaced, so an older
 * in-flight read cannot cache a snapshot that predates a mutation.
 */
let epoch = 0;

function serializeRegistry(keys: ReadonlySet<string>, legacyChecked: ReadonlySet<string>): string {
  return JSON.stringify({
    v: PENDING_CLEAR_REGISTRY_VERSION,
    keys: [...keys].sort(),
    legacyChecked: [...legacyChecked].sort(),
  });
}

type ParsedRegistry = {
  readonly keys: ReadonlySet<string>;
  readonly legacyChecked: ReadonlySet<string>;
};

function parseRegistry(raw: string | null): ParsedRegistry | undefined {
  if (raw === null) {
    // No registry yet: this install may predate the shared registry and still
    // hold legacy per-key markers, so each key must be checked once.
    return { keys: new Set(), legacyChecked: new Set() };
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
  const record = parsed as {
    readonly v?: unknown;
    readonly keys?: unknown;
    readonly legacyChecked?: unknown;
  };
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
  if (record.legacyChecked === undefined) {
    // A registry written before legacy tracking may still coexist with legacy
    // per-key markers, so no key has completed the one-time marker check yet.
    return { keys, legacyChecked: new Set() };
  }
  if (!Array.isArray(record.legacyChecked)) {
    return undefined;
  }
  const legacyChecked = new Set<string>();
  for (const key of record.legacyChecked) {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- each decoded legacyChecked entry is validated as a string at this boundary
    if (typeof key !== 'string') {
      return undefined;
    }
    legacyChecked.add(key);
  }
  return { keys, legacyChecked };
}

function cacheIfBounded(keys: ReadonlySet<string>, legacyChecked: ReadonlySet<string>): void {
  cache =
    keys.size <= PENDING_CLEAR_REGISTRY_MAX_CACHED_KEYS
      ? { keys, legacyChecked, expiresAt: Date.now() + PENDING_CLEAR_REGISTRY_CACHE_TTL_MS }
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

function commitMutation(keys: ReadonlySet<string>, legacyChecked: ReadonlySet<string>): void {
  epoch += 1;
  inFlight = undefined;
  cacheIfBounded(keys, legacyChecked);
}

function isInFlightExpired(entry: RegistryInFlightRead, now: number): boolean {
  return now < entry.startedAt || now - entry.startedAt >= PENDING_CLEAR_REGISTRY_IN_FLIGHT_TTL_MS;
}

async function readRegistrySnapshot(
  startedEpoch: number,
  stillCurrent: () => boolean = () => true
): Promise<RegistrySnapshot> {
  const result = await readPendingClearMarker(PENDING_CLEAR_REGISTRY_KEY);
  if (result.status === 'unreadable') {
    return { status: 'unreadable' };
  }
  const parsed = parseRegistry(result.value);
  if (parsed === undefined) {
    return { status: 'unreadable' };
  }
  const stale = startedEpoch !== epoch || !stillCurrent();
  if (!stale) {
    cacheIfBounded(parsed.keys, parsed.legacyChecked);
  }
  return {
    status: 'value',
    keys: parsed.keys,
    retried: result.retried,
    legacyChecked: parsed.legacyChecked,
    stale,
  };
}

function readRegistrySnapshotCached(): Promise<RegistrySnapshot> {
  if (cache !== undefined) {
    if (Date.now() < cache.expiresAt) {
      return Promise.resolve({
        status: 'value',
        keys: cache.keys,
        retried: false,
        legacyChecked: cache.legacyChecked,
      });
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
 * Reads the shared pending-clear registry. Concurrent callers share one
 * SecureStore read, readable snapshots are cached for a bounded TTL, and an
 * unreadable registry is never cached so later attempts fail closed again.
 */
export function readPendingClearRegistry(): Promise<PendingClearRegistryRead> {
  return readRegistrySnapshotCached();
}

type PendingClearKeyRequest = {
  readonly key: string;
  readonly resolve: (result: PendingClearRegistryRead) => void;
  readonly reject: (error: unknown) => void;
};

type PendingClearKeyWave = {
  readonly registry: Promise<RegistrySnapshot>;
  readonly requests: PendingClearKeyRequest[];
};

let pendingKeyWave: PendingClearKeyWave | undefined = undefined;

function recordLegacyChecked(keys: ReadonlySet<string>): Promise<void> {
  return chainSave(PENDING_CLEAR_REGISTRY_KEY, async () => {
    beginMutation();
    const current = await readRegistrySnapshot(epoch);
    if (current.status === 'unreadable') {
      return;
    }
    const legacyChecked = new Set(current.legacyChecked);
    let changed = false;
    for (const key of keys) {
      if (!legacyChecked.has(key)) {
        legacyChecked.add(key);
        changed = true;
      }
    }
    if (!changed) {
      commitMutation(current.keys, current.legacyChecked);
      return;
    }
    if (
      !(await writePendingClearMarker(
        PENDING_CLEAR_REGISTRY_KEY,
        serializeRegistry(current.keys, legacyChecked)
      ))
    ) {
      return;
    }
    commitMutation(current.keys, legacyChecked);
  });
}

async function processPendingKeyWave(wave: PendingClearKeyWave): Promise<void> {
  const { requests } = wave;
  try {
    const registry = await wave.registry;
    if (registry.status === 'unreadable') {
      for (const request of requests) {
        request.resolve({ status: 'unreadable' });
      }
      return;
    }
    const unchecked: PendingClearKeyRequest[] = [];
    for (const request of requests) {
      if (registry.keys.has(request.key) || registry.legacyChecked.has(request.key)) {
        request.resolve({
          status: 'value',
          keys: registry.keys,
          retried: registry.retried,
        });
      } else {
        unchecked.push(request);
      }
    }
    if (unchecked.length === 0) {
      return;
    }
    const checks = await Promise.all(
      unchecked.map(async request => ({
        request,
        legacy: await readPendingClearMarker(pendingClearMarkerKey(request.key)),
      }))
    );
    const keysToRecord = new Set<string>();
    const awaitingRecord: {
      readonly request: PendingClearKeyRequest;
      readonly retried: boolean;
    }[] = [];
    for (const { request, legacy } of checks) {
      if (legacy.status === 'unreadable') {
        request.resolve({ status: 'unreadable' });
      } else {
        const retried = registry.retried || legacy.retried;
        if (legacy.value === PENDING_CLEAR_MARKER_VALUE) {
          request.resolve({
            status: 'value',
            keys: new Set([...registry.keys, request.key]),
            retried,
          });
        } else if (registry.stale === true) {
          request.resolve({ status: 'value', keys: registry.keys, retried });
        } else {
          keysToRecord.add(request.key);
          awaitingRecord.push({ request, retried });
        }
      }
    }
    if (awaitingRecord.length === 0) {
      return;
    }
    try {
      await recordLegacyChecked(keysToRecord);
    } catch (error) {
      for (const { request } of awaitingRecord) {
        request.reject(error);
      }
      return;
    }
    for (const { request, retried } of awaitingRecord) {
      request.resolve({ status: 'value', keys: registry.keys, retried });
    }
  } catch (error) {
    for (const request of requests) {
      request.reject(error);
    }
  }
}

/**
 * Reads the shared registry for one preference key. A legacy per-key marker
 * from earlier releases is checked once per key, then its completion is
 * recorded in the shared registry so later loads consult only the registry.
 * Cold-start loads that begin in the same turn form one wave, so their legacy
 * marker checks share a single registry read and write.
 * A legacy marker is reported as pending so the load path removes the stale
 * value and then clears the legacy item with its registry entry.
 */
export function readPendingClearRegistryForKey(key: string): Promise<PendingClearRegistryRead> {
  return new Promise<PendingClearRegistryRead>((resolve, reject) => {
    let wave = pendingKeyWave;
    if (wave === undefined) {
      wave = { registry: readRegistrySnapshotCached(), requests: [] };
      const activeWave = wave;
      pendingKeyWave = activeWave;
      queueMicrotask(() => {
        if (pendingKeyWave === activeWave) {
          pendingKeyWave = undefined;
        }
        void processPendingKeyWave(activeWave);
      });
    }
    wave.requests.push({ key, resolve, reject });
  });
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
      commitMutation(current.keys, current.legacyChecked);
      return true;
    }
    const keys = new Set([...current.keys, key]);
    if (
      !(await writePendingClearMarker(
        PENDING_CLEAR_REGISTRY_KEY,
        serializeRegistry(keys, current.legacyChecked)
      ))
    ) {
      return false;
    }
    commitMutation(keys, current.legacyChecked);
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
      if (!(await deletePendingClearMarker(pendingClearMarkerKey(key)))) {
        return false;
      }
      commitMutation(current.keys, current.legacyChecked);
      return true;
    }
    const keys = new Set(current.keys);
    keys.delete(key);
    const landed =
      keys.size === 0 && current.legacyChecked.size === 0
        ? await deletePendingClearMarker(PENDING_CLEAR_REGISTRY_KEY)
        : await writePendingClearMarker(
            PENDING_CLEAR_REGISTRY_KEY,
            serializeRegistry(keys, current.legacyChecked)
          );
    if (!landed) {
      return false;
    }
    commitMutation(keys, current.legacyChecked);
    return deletePendingClearMarker(pendingClearMarkerKey(key));
  });
}
