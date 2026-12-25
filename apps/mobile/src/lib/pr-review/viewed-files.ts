/* eslint-disable max-lines -- one cohesive viewed-files module: provider keying, the bounded shard cache, legacy migration, and clear fencing share one state machine */
import { z } from 'zod';

import { type ProviderPrRef, providerPrRefKey } from '@kilocode/app-shared/provider-review';

import { writeAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  deleteStoredValueWithRetry,
  readStoredValueForUpdate,
  writeStoredValueSafe,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { providerPrTriple } from '@/lib/pr-review/provider-pr-ref';
import { PR_REVIEW_VIEWED_KEY } from '@/lib/storage-keys';

type ViewedFileEntry = {
  headSha: string;
  viewedPaths: string[];
};

type ViewedFileMap = Record<string, ViewedFileEntry>;

const viewedFileEntrySchema = z.object({
  headSha: z.string(),
  viewedPaths: z.array(z.string()),
});
const rawViewedFileMapSchema = z.record(z.string(), z.unknown());

const VIEWED_FILES_PR_LIMIT = 20;
const VIEWED_FILES_CACHE_TTL_MS = 60_000;
const SHARD_READ_MAX_ATTEMPTS = 5;
const KV_CLEAR_RETRY_DELAYS_MS = [250, 500, 1000] as const;
const LEGACY_MIGRATION_SCOPE = `${PR_REVIEW_VIEWED_KEY}:legacy-migration`;
const LEGACY_MIGRATION_MARKER_KEY = 'migrated';

/** The encrypted-KV calls this module uses, kept structural so the lazy import
 * never pulls the native SQLCipher chain into this module's types. */
type ViewedFilesKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
  evictOldestEntries: (scope: string, maxEntries: number) => Promise<number>;
};

let kvModulePromise: Promise<ViewedFilesKv | null> | null = null;

// eslint-disable-next-line require-await, @typescript-eslint/require-await -- single-flight must memoize the lazy import synchronously before any await; the awaits live inside the memoized import chain (same pattern as openDatabase in encrypted-kv.ts)
async function loadKv(): Promise<ViewedFilesKv | null> {
  kvModulePromise ??= (async () => {
    try {
      return await import('@/lib/persist/encrypted-kv');
    } catch {
      // The native SQLCipher chain cannot load in a node test environment.
      // Treat it as "KV unavailable" so consumers still import cleanly.
      return null;
    }
  })();
  return kvModulePromise;
}

type CachedShard = {
  entry: ViewedFileEntry | null;
  expiresAt: number;
};

// Bounded per-PR shard cache. Each entry expires after VIEWED_FILES_CACHE_TTL_MS
// and the map holds at most VIEWED_FILES_PR_LIMIT shards (the same cap as the
// durable scope). Sign-out, account switches, and disk eviction invalidate it.
const shardCache = new Map<string, CachedShard>();

// Legacy fallback map, used only when the native encrypted-KV chain cannot load
// (for example in a node test environment). Production always reads the shards.
let legacyFallbackMap: ViewedFileMap | null = null;

// Monotonic account-boundary epoch. `clearViewedFiles` and the test reset bump
// it synchronously, so any read, migration, or queued toggle started before a
// clear can detect the boundary move and discard its work instead of
// publishing the previous account's data.
let clearEpoch = 0;

// Monotonic cache-write epoch. Toggles bump it whenever they publish a shard
// (including after an eviction that cleared the cache). A cold disk read that
// crosses a write re-checks the cache / re-reads instead of returning an empty
// or pre-write result.
let writeEpoch = 0;

// Number of clears currently in flight. A read started while a clear is
// pending must not observe the previous account's shards before they are
// deleted.
let clearsInFlight = 0;

// Legacy SecureStore migration state. The monolithic map is migrated into
// per-PR encrypted-KV shards once per process/account; the legacy key is
// deleted only after every shard write succeeds.
type LegacyMigrationStatus = 'ok' | 'unreadable' | 'error';
let legacyMigrationDone = false;
let legacyMigrationPromise: Promise<LegacyMigrationStatus> | null = null;

type ViewedFilePrRef = {
  owner: string;
  repo: string;
  number: number;
};

/**
 * A viewed-files identity: the legacy GitHub triple or any provider ref
 * (s6). The GitHub bytes never change — a set stored before the provider
 * surface keeps loading — and a provider ref folds the s1 collision-free
 * `providerPrRefKey` into the key, so one GitLab project on two instances,
 * or a GitLab MR and a same-numbered GitHub PR, can never share a set
 * (identity rule 17).
 */
export type ViewedFilesRef = ProviderPrRef | ViewedFilePrRef;

/**
 * The durable shard key for a ref: the provider-scoped identity (rule 17) the
 * viewed set is stored under. Exported so the `useSyncExternalStore` mirror
 * keys its snapshots by exactly the same bytes the durable shards use.
 */
export function viewedFilesKey(ref: ViewedFilesRef): string {
  if ('platform' in ref) {
    const triple = providerPrTriple(ref);
    const legacy = `${triple.owner.toLowerCase()}/${triple.repo.toLowerCase()}#${triple.number}`;
    if (ref.platform === 'github') {
      return legacy;
    }
    return `${legacy}@${providerPrRefKey(ref)}`;
  }
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
}

function parseMap(raw: string | null): ViewedFileMap {
  if (raw == null || raw.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const shape = rawViewedFileMapSchema.safeParse(parsed);
    if (!shape.success) {
      return {};
    }
    // Drop any structurally invalid entry rather than trusting a cast, so
    // one corrupt record can't make getViewedFiles return a non-array or
    // make toggleViewedFile throw on `.includes`.
    return Object.fromEntries(
      Object.entries(shape.data).flatMap<[string, ViewedFileEntry]>(([key, value]) => {
        const entry = viewedFileEntrySchema.safeParse(value);
        return entry.success ? [[key, entry.data]] : [];
      })
    );
  } catch {
    return {};
  }
}

function parseEntry(raw: string | null): ViewedFileEntry | null {
  if (raw == null || raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const entry = viewedFileEntrySchema.safeParse(parsed);
    return entry.success ? entry.data : null;
  } catch {
    return null;
  }
}

function toJsonString(map: ViewedFileMap): string {
  return JSON.stringify(map);
}

function computeNextViewedPaths(
  existing: ViewedFileEntry | undefined,
  headSha: string,
  path: string
): string[] {
  if (!existing || existing.headSha !== headSha) {
    // Fresh PR or SHA changed: start a clean set with this one path.
    return [path];
  }
  if (existing.viewedPaths.includes(path)) {
    return existing.viewedPaths.filter(p => p !== path);
  }
  return [...existing.viewedPaths, path];
}

type CachedShardLookup = {
  hit: boolean;
  entry: ViewedFileEntry | null;
};

function readCachedShard(key: string): CachedShardLookup {
  const cached = shardCache.get(key);
  if (!cached) {
    return { hit: false, entry: null };
  }
  if (cached.expiresAt <= Date.now()) {
    shardCache.delete(key);
    return { hit: false, entry: null };
  }
  // Refresh insertion order so the bounded cache evicts the least recently
  // used shard, not the oldest inserted one.
  shardCache.delete(key);
  shardCache.set(key, cached);
  return { hit: true, entry: cached.entry };
}

function cacheShard(key: string, entry: ViewedFileEntry | null): void {
  shardCache.delete(key);
  while (shardCache.size >= VIEWED_FILES_PR_LIMIT) {
    const oldest = shardCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    shardCache.delete(oldest);
  }
  shardCache.set(key, { entry, expiresAt: Date.now() + VIEWED_FILES_CACHE_TTL_MS });
}

async function writeLegacyMapToKv(
  kv: ViewedFilesKv,
  map: ViewedFileMap,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  const entries = Object.entries(map).slice(-VIEWED_FILES_PR_LIMIT);
  try {
    for (const [key, entry] of entries) {
      if (startClearEpoch !== clearEpoch) {
        return 'ok';
      }
      // A shard that already exists is newer than the legacy map (for example
      // after a prior migration whose legacy-key delete was refused): never
      // overwrite it with stale legacy data.
      // eslint-disable-next-line no-await-in-loop -- per-key sequential writes keep the clear-epoch check between shards
      const existing = await kv.getItem(PR_REVIEW_VIEWED_KEY, key);
      if (existing === null) {
        // eslint-disable-next-line no-await-in-loop -- per-key sequential writes keep the clear-epoch check between shards
        await kv.setItem(PR_REVIEW_VIEWED_KEY, key, JSON.stringify(entry));
      }
    }
    if (entries.length > 0) {
      await kv.evictOldestEntries(PR_REVIEW_VIEWED_KEY, VIEWED_FILES_PR_LIMIT);
    }
  } catch {
    return 'error';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  legacyMigrationDone = true;
  try {
    await deleteStoredValueWithRetry(PR_REVIEW_VIEWED_KEY);
  } catch {
    // The shards landed; record a durable marker so a failed legacy-key delete
    // cannot replay this map over newer shards on the next launch.
    try {
      await markLegacyMigration(kv);
    } catch {
      // The per-shard existence check above still skips newer shards.
    }
  }
  return 'ok';
}

async function hasLegacyMigrationMarker(kv: ViewedFilesKv): Promise<boolean> {
  try {
    return (await kv.getItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY)) !== null;
  } catch {
    // If the marker cannot be read, fall through to the per-shard check in
    // writeLegacyMapToKv, which never overwrites an existing shard.
    return false;
  }
}

async function markLegacyMigration(kv: ViewedFilesKv): Promise<void> {
  await kv.setItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY, '1');
}

// Reads the legacy monolithic map before taking the per-key write queue, so a
// slow keychain read can never block a clear (or a toggle behind one). The
// actual shard writes and the legacy delete run inside `chainSave`, serialized
// with toggles and clears.
async function runLegacyMigrationForRead(
  kv: ViewedFilesKv,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  const read = await readStoredValueForUpdate(PR_REVIEW_VIEWED_KEY);
  if (read.status === 'unreadable') {
    return 'unreadable';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  if (read.value === null || read.value.length === 0) {
    legacyMigrationDone = true;
    return 'ok';
  }
  if (await hasLegacyMigrationMarker(kv)) {
    // A previous run migrated this map (and its legacy-key delete failed):
    // never replay the lingering legacy copy over newer shards.
    legacyMigrationDone = true;
    return 'ok';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  const map = parseMap(read.value);
  return chainSave(PR_REVIEW_VIEWED_KEY, () =>
    legacyMigrationDone || startClearEpoch !== clearEpoch
      ? Promise.resolve('ok')
      : writeLegacyMapToKv(kv, map, startClearEpoch)
  );
}

async function trackLegacyMigration(
  attempt: Promise<LegacyMigrationStatus>
): Promise<LegacyMigrationStatus> {
  try {
    return await attempt;
  } finally {
    if (legacyMigrationPromise === attempt) {
      legacyMigrationPromise = null;
    }
  }
}

function migrateLegacyForRead(
  kv: ViewedFilesKv,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  if (legacyMigrationDone) {
    return Promise.resolve('ok');
  }
  if (legacyMigrationPromise) {
    return legacyMigrationPromise;
  }
  const attempt = runLegacyMigrationForRead(kv, startClearEpoch);
  legacyMigrationPromise = attempt;
  return trackLegacyMigration(attempt);
}

// Toggles already hold the per-key queue slot; they run the migration read and
// writes directly in that slot instead of awaiting a read-side migration that
// may itself be waiting for the queue.
async function migrateLegacyInChain(
  kv: ViewedFilesKv,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  if (legacyMigrationDone) {
    return 'ok';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  const read = await readStoredValueForUpdate(PR_REVIEW_VIEWED_KEY);
  if (read.status === 'unreadable') {
    return 'unreadable';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  if (read.value === null || read.value.length === 0) {
    legacyMigrationDone = true;
    return 'ok';
  }
  if (await hasLegacyMigrationMarker(kv)) {
    legacyMigrationDone = true;
    return 'ok';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  return writeLegacyMapToKv(kv, parseMap(read.value), startClearEpoch);
}

export async function getViewedFiles(ref: ViewedFilesRef, headSha: string): Promise<string[]> {
  if (clearsInFlight > 0) {
    return [];
  }
  const startClearEpoch = clearEpoch;
  const kv = await loadKv();
  if (!kv) {
    return getViewedFilesFromLegacyFallback(ref, headSha, startClearEpoch);
  }
  if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
    return [];
  }
  const key = viewedFilesKey(ref);
  const migration = await migrateLegacyForRead(kv, startClearEpoch);
  if (migration !== 'ok') {
    return [];
  }
  if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
    return [];
  }
  const pathsFor = (entry: ViewedFileEntry | null): string[] =>
    entry?.headSha === headSha ? entry.viewedPaths : [];
  for (let attempt = 0; attempt < SHARD_READ_MAX_ATTEMPTS; attempt += 1) {
    if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
      return [];
    }
    const cached = readCachedShard(key);
    if (cached.hit) {
      return pathsFor(cached.entry);
    }
    const writeEpochBefore = writeEpoch;
    let raw: string | null = null;
    try {
      // eslint-disable-next-line no-await-in-loop -- retry cadence: each disk read must settle before the next epoch check
      raw = await kv.getItem(PR_REVIEW_VIEWED_KEY, key);
    } catch {
      return [];
    }
    if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
      return [];
    }
    if (writeEpochBefore === writeEpoch) {
      const entry = parseEntry(raw);
      cacheShard(key, entry);
      return pathsFor(entry);
    }
    // A toggle (possibly with eviction) published a newer shard while this
    // cold read was in flight. Do not cache or return the pre-write value:
    // consult the cache or re-read on the next iteration.
  }
  const cached = readCachedShard(key);
  return cached.hit ? pathsFor(cached.entry) : [];
}

/**
 * Toggle a single file path in the viewed set for a PR; the shard's key is the
 * one `viewedFilesKey` builds for the ref. When the incoming `headSha` differs from the
 * stored one the viewedPaths are reset (file paths from a previous SHA are
 * almost certainly stale and shouldn't be re-marked). The durable scope is
 * LRU-trimmed to VIEWED_FILES_PR_LIMIT shards by most-recently-touched.
 */
type ToggleViewedFileInput = ViewedFilesRef & {
  headSha: string;
  path: string;
};

export async function toggleViewedFile(input: ToggleViewedFileInput): Promise<void> {
  // Capture the account-boundary epoch synchronously so a clear queued behind
  // this toggle makes it abort before it reads or writes anything.
  const startClearEpoch = clearEpoch;
  const { headSha, path } = input;
  await writeAccountMetadata(PR_REVIEW_VIEWED_KEY, async () => {
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    const kv = await loadKv();
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    if (!kv) {
      await toggleViewedFileLegacyFallback(input, startClearEpoch);
      return;
    }
    const migration = await migrateLegacyInChain(kv, startClearEpoch);
    if (migration !== 'ok' || startClearEpoch !== clearEpoch) {
      return;
    }
    const key = viewedFilesKey(input);
    const cached = readCachedShard(key);
    let existing: ViewedFileEntry | null = null;
    if (cached.hit) {
      existing = cached.entry;
    } else {
      let raw: string | null = null;
      try {
        raw = await kv.getItem(PR_REVIEW_VIEWED_KEY, key);
      } catch {
        // A failed read is NOT an empty shard: persisting one derived from it
        // would wipe the stored viewed set. Abort the toggle.
        return;
      }
      if (startClearEpoch !== clearEpoch) {
        return;
      }
      existing = parseEntry(raw);
    }
    const nextViewedPaths = computeNextViewedPaths(existing ?? undefined, headSha, path);
    const nextEntry: ViewedFileEntry = { headSha, viewedPaths: nextViewedPaths };

    let writeFailed = false;
    try {
      await kv.setItem(PR_REVIEW_VIEWED_KEY, key, JSON.stringify(nextEntry));
    } catch {
      // Best effort: the caller publishes the optimistic set without awaiting
      // this. The in-memory cache still advances so the current run stays
      // consistent.
      writeFailed = true;
    }
    let evicted = 0;
    if (!writeFailed) {
      try {
        evicted = await kv.evictOldestEntries(PR_REVIEW_VIEWED_KEY, VIEWED_FILES_PR_LIMIT);
      } catch {
        // Eviction is best-effort maintenance; a failure must not reject the
        // toggle that already landed.
      }
    }
    if (startClearEpoch !== clearEpoch) {
      // An account boundary cleared the set while this toggle was in flight:
      // the queued clear removes the write, and memory stays empty.
      return;
    }
    if (evicted > 0) {
      // Eviction removed rows from disk; drop cached shards so a deleted PR
      // cannot keep answering from memory, then cache the shard this toggle
      // just wrote so a racing cold read for it sees the fresh state.
      shardCache.clear();
    }
    cacheShard(key, nextEntry);
    writeEpoch += 1;
  });
}

async function getViewedFilesFromLegacyFallback(
  ref: ViewedFilesRef,
  headSha: string,
  startClearEpoch: number
): Promise<string[]> {
  if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
    return [];
  }
  let map = legacyFallbackMap;
  if (map === null) {
    const writeEpochBefore = writeEpoch;
    const read = await readStoredValueForUpdate(PR_REVIEW_VIEWED_KEY);
    if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
      return [];
    }
    if (writeEpochBefore !== writeEpoch) {
      map = legacyFallbackMap;
    } else if (read.status === 'unreadable') {
      return [];
    } else {
      map = parseMap(read.value);
      legacyFallbackMap = map;
    }
  }
  if (!map) {
    return [];
  }
  const entry = map[viewedFilesKey(ref)];
  if (!entry || entry.headSha !== headSha) {
    return [];
  }
  return entry.viewedPaths;
}

async function toggleViewedFileLegacyFallback(
  input: ToggleViewedFileInput,
  startClearEpoch: number
): Promise<void> {
  let map = legacyFallbackMap;
  if (map === null) {
    const read = await readStoredValueForUpdate(PR_REVIEW_VIEWED_KEY);
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    if (read.status === 'unreadable') {
      return;
    }
    map = parseMap(read.value);
  }
  const { headSha, path } = input;
  const key = viewedFilesKey(input);
  const existing = map[key];
  const nextViewedPaths = computeNextViewedPaths(existing, headSha, path);
  const nextEntry: ViewedFileEntry = { headSha, viewedPaths: nextViewedPaths };
  const reordered: ViewedFileMap = {};
  for (const [existingKey, value] of Object.entries(map)) {
    if (existingKey !== key) {
      reordered[existingKey] = value;
    }
  }
  reordered[key] = nextEntry;
  const trimmedEntries = Object.entries(reordered).slice(-VIEWED_FILES_PR_LIMIT);
  const trimmed: ViewedFileMap = {};
  for (const [trimmedKey, value] of trimmedEntries) {
    trimmed[trimmedKey] = value;
  }
  await writeStoredValueSafe(PR_REVIEW_VIEWED_KEY, toJsonString(trimmed));
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  legacyFallbackMap = trimmed;
  writeEpoch += 1;
}

async function delayMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, ms);
  await promise;
}

// Mirrors deleteStoredValueWithRetry's cadence: a scope clear that gives up
// after one attempt leaves durable shards behind for the next account to read.
async function clearKvScopeWithRetry(kv: ViewedFilesKv): Promise<void> {
  for (const retryDelayMs of KV_CLEAR_RETRY_DELAYS_MS) {
    try {
      // eslint-disable-next-line no-await-in-loop -- retry cadence: each attempt must settle before the next backoff
      await kv.clearScope(PR_REVIEW_VIEWED_KEY);
      return;
    } catch {
      // eslint-disable-next-line no-await-in-loop -- backoff between attempts
      await delayMs(retryDelayMs);
    }
  }
  await kv.clearScope(PR_REVIEW_VIEWED_KEY);
}

export async function clearViewedFiles(): Promise<void> {
  // Fence first: a concurrent getViewedFiles must not return the prior
  // account's paths (or publish a read of the not-yet-deleted value) while
  // deletion is in flight.
  clearsInFlight += 1;
  clearEpoch += 1;
  shardCache.clear();
  legacyFallbackMap = {};
  legacyMigrationDone = true;
  try {
    // Clearing the encrypted-KV scope and deleting any legacy SecureStore key
    // share one chain slot, so an in-flight toggle ahead of this clear lands
    // before the delete and a toggle behind it can never resurrect old data.
    await chainSave(PR_REVIEW_VIEWED_KEY, async () => {
      shardCache.clear();
      legacyFallbackMap = {};
      const kv = await loadKv();
      const failures: Error[] = [];
      const recordFailure = (error: unknown): void => {
        failures.push(error instanceof Error ? error : new Error(String(error)));
      };
      if (kv) {
        try {
          await clearKvScopeWithRetry(kv);
        } catch (error) {
          recordFailure(error);
        }
      }
      try {
        await deleteStoredValueWithRetry(PR_REVIEW_VIEWED_KEY);
      } catch (error) {
        recordFailure(error);
        if (kv) {
          // The legacy key survived; mark it consumed so a later launch cannot
          // replay the cleared map into the wiped scope.
          try {
            await markLegacyMigration(kv);
          } catch {
            // Preserve the legacy delete failure surfaced below.
          }
        }
      }
      shardCache.clear();
      legacyFallbackMap = {};
      const failure = failures.at(0);
      if (failure !== undefined) {
        throw failure;
      }
    });
  } finally {
    clearsInFlight -= 1;
  }
}

/**
 * For tests: drop the process-lifetime cache and migration state so a test
 * that swaps the fake stores gets a fresh read. Mirrors
 * `clearHighlightCacheForTests`.
 */
export function resetViewedFilesCacheForTests(): void {
  shardCache.clear();
  legacyFallbackMap = null;
  legacyMigrationDone = false;
  legacyMigrationPromise = null;
  clearEpoch += 1;
  writeEpoch += 1;
}
