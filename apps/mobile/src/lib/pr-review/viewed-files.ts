/* eslint-disable max-lines -- one cohesive viewed-files module: provider keying, the bounded shard cache, legacy migration, and clear fencing share one state machine */
import { z } from 'zod';

import {
  providerPrIdentityKey,
  providerPrLegacyKey,
  type ProviderPrRef,
} from '@kilocode/app-shared/provider-review';

import { writeAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  deletePendingClearMarker,
  deleteStoredValueWithRetry,
  readPendingClearMarker,
  readStoredValueForUpdate,
  writePendingClearMarker,
  writeStoredValueSafe,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { providerPrTriple } from '@/lib/pr-review/provider-pr-ref';
import { PR_REVIEW_VIEWED_KEY } from '@/lib/storage-keys';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

type ViewedFileEntry = {
  headSha: string;
  viewedPaths: string[];
};

type ViewedFileMap = Record<string, ViewedFileEntry>;

const viewedFileEntrySchema = z.object({
  headSha: z.string(),
  viewedPaths: z.array(z.string()),
});
const viewedFileMetadataSchema = z.object({
  headSha: z.string(),
  generation: z.string().optional(),
});
const rawViewedFileMapSchema = z.record(z.string(), z.unknown());

const VIEWED_FILES_PR_LIMIT = 20;
const VIEWED_FILES_CACHE_TTL_MS = 60_000;
const SHARD_READ_MAX_ATTEMPTS = 5;
const KV_CLEAR_RETRY_DELAYS_MS = [250, 500, 1000] as const;
const VIEWED_PATHS_SCOPE = `${PR_REVIEW_VIEWED_KEY}:paths`;
const LEGACY_MIGRATION_SCOPE = `${PR_REVIEW_VIEWED_KEY}:legacy-migration`;
const LEGACY_MIGRATION_MARKER_KEY = 'migrated';
const DURABLE_LEGACY_MIGRATION_MARKER_KEY = `${PR_REVIEW_VIEWED_KEY}-legacy-migration-done`;
const CLEAR_PENDING_MARKER_KEY = `${PR_REVIEW_VIEWED_KEY}-clear-pending`;
const CLEAR_FENCE_SCOPE = `${PR_REVIEW_VIEWED_KEY}:clear-fence`;
const CLEAR_FENCE_KEY = 'pending';
// In-memory queue for fence writes and removals. Clears and read-side fence
// reconciliation both mutate the two fence stores, so serializing them keeps a
// stale reconciliation from deleting a fence a newer failed clear just wrote.
const CLEAR_FENCE_CHAIN_KEY = `${PR_REVIEW_VIEWED_KEY}:clear-fence-chain`;

/** The encrypted-KV calls this module uses, kept structural so the lazy import
 * never pulls the native SQLCipher chain into this module's types. */
type ViewedFilesKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  setItems: (
    scope: string,
    items: readonly { readonly k: string; readonly value: string }[]
  ) => Promise<void>;
  removeItem: (scope: string, k: string) => Promise<void>;
  removeItems: (scope: string, keys: readonly string[]) => Promise<void>;
  removeKeyPrefix: (scope: string, prefix: string) => Promise<void>;
  listKeysByPrefix: (scope: string, prefix: string) => Promise<string[]>;
  clearScope: (scope: string) => Promise<void>;
  listEntries: (scope: string) => Promise<{ k: string; updatedAt: number }[]>;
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
  headSha: string | null;
  pathSet: Set<string>;
  paths: string[] | null;
  // Path-row generation stored in the metadata row. `null` is the legacy
  // unversioned layout whose path rows are keyed directly under the PR prefix.
  generation: string | null;
  // True while disk state is a legacy `{ headSha, viewedPaths }` blob or a
  // failed write left the compact metadata and path rows out of sync, so the
  // next toggle rewrites the full path set before replacing the metadata row.
  legacyBlob: boolean;
  expiresAt: number;
};

// Bounded per-PR shard cache. Each entry expires after VIEWED_FILES_CACHE_TTL_MS
// and the map holds at most VIEWED_FILES_PR_LIMIT shards (the same cap as the
// durable scope). Sign-out, account switches, and disk eviction invalidate it.
const shardCache = new Map<string, CachedShard>();

// The PR whose metadata row and overflow check already landed for the current
// in-memory shard state. Consecutive toggles on the same warm PR skip the
// metadata touch and LRU scan; every eviction, failure, clear, or reset drops
// it so the next toggle re-verifies the bounded scope.
let lastTouchedKey: string | null = null;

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

// Process-lifetime fail-closed latch for a clear that could not confirm both
// durable deletions. While set, reads return empty and toggles abort, so a
// failed account-boundary clear cannot leave the previous account's shards
// readable or let the next account merge onto them. A later clear that lands
// releases it.
let clearBlocked = false;

// Whether the durable clear-pending marker has been checked for this process
// (or superseded by a successful clear). Absence is memoized so hot reads do
// not hit the keychain; a later clear resets it.
let clearMarkerChecked = false;

// Single-flight reconciliation of a durable clear fence. Concurrent readers
// and toggles share one in-flight check so a toggle cannot clear a stale fence
// and publish a new shard while another caller's reconciliation is still
// inspecting the scope and would misread that shard as surviving prior-account
// data and latch `clearBlocked`.
type ClearFenceReconciliation = {
  epoch: number;
  promise: Promise<boolean>;
};
let clearFenceReconciliation: ClearFenceReconciliation | null = null;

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
    return providerPrIdentityKey(providerPrTriple(ref), ref);
  }
  return providerPrLegacyKey(ref);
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

type ParsedStoredEntry =
  | { kind: 'legacy'; headSha: string; viewedPaths: string[] }
  | { kind: 'compact'; headSha: string; generation: string | null }
  | null;

function parseStoredEntry(raw: string | null): ParsedStoredEntry {
  if (raw == null || raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- JSON.parse returns unknown; typeof narrows the object shape before schema validation
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    // An object carrying `viewedPaths` is a legacy shard: it must satisfy the
    // full legacy schema or be rejected. Falling through to compact metadata
    // validation would accept a corrupt legacy entry as `{ headSha }` and
    // silently drop its paths.
    if (Object.hasOwn(parsed, 'viewedPaths')) {
      const legacy = viewedFileEntrySchema.safeParse(parsed);
      return legacy.success
        ? { kind: 'legacy', headSha: legacy.data.headSha, viewedPaths: legacy.data.viewedPaths }
        : null;
    }
    const metadata = viewedFileMetadataSchema.safeParse(parsed);
    return metadata.success
      ? {
          kind: 'compact',
          headSha: metadata.data.headSha,
          generation: metadata.data.generation ?? null,
        }
      : null;
  } catch {
    return null;
  }
}

function viewedPathsPrefix(key: string): string {
  return `${key.length}:${key}:`;
}

function viewedPathRowKey(key: string, path: string): string {
  return `${viewedPathsPrefix(key)}${path}`;
}

// NUL cannot appear in a POSIX file path, so a leading NUL safely marks a
// generation-scoped path row without colliding with the legacy row layout.
const PATH_GENERATION_MARKER = '\u0000';

let generationCounter = 0;

function createGeneration(): string {
  generationCounter += 1;
  return `${Date.now().toString(36)}-${generationCounter.toString(36)}`;
}

function viewedGenerationPrefix(key: string, generation: string): string {
  return `${viewedPathsPrefix(key)}${PATH_GENERATION_MARKER}${generation}:`;
}

function viewedPathRowKeyFor(key: string, path: string, generation: string | null): string {
  return generation === null
    ? viewedPathRowKey(key, path)
    : `${viewedGenerationPrefix(key, generation)}${path}`;
}

function metadataValue(headSha: string, generation: string | null): string {
  return JSON.stringify(generation === null ? { headSha } : { headSha, generation });
}

async function removeGenerationPrefix(kv: ViewedFilesKv, generation: string): Promise<void> {
  try {
    await kv.removeKeyPrefix(VIEWED_PATHS_SCOPE, generation);
  } catch {
    // Orphan rows from the uncommitted generation are swept on a later write.
  }
}

// Removes path rows that the active metadata row no longer references:
// previous generations after a rewrite, and orphan rows left behind by a
// failed write. Best-effort because the metadata row already points at the
// new generation; the next rewrite or eviction sweeps any remainder.
async function sweepStalePathRows(
  kv: ViewedFilesKv,
  key: string,
  activeGeneration: string | null
): Promise<void> {
  const prefix = viewedPathsPrefix(key);
  const activePrefix =
    activeGeneration === null ? null : viewedGenerationPrefix(key, activeGeneration);
  try {
    const rowKeys = await kv.listKeysByPrefix(VIEWED_PATHS_SCOPE, prefix);
    const stale = rowKeys.filter(rowKey => {
      const suffix = rowKey.slice(prefix.length);
      if (suffix.startsWith(PATH_GENERATION_MARKER)) {
        return activePrefix === null || !rowKey.startsWith(activePrefix);
      }
      return activeGeneration !== null;
    });
    if (stale.length > 0) {
      await kv.removeItems(VIEWED_PATHS_SCOPE, stale);
    }
  } catch {
    // The active generation is already readable; a later sweep retries.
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
  shard: CachedShard | null;
};

function readCachedShard(key: string): CachedShardLookup {
  const cached = shardCache.get(key);
  if (!cached) {
    return { hit: false, shard: null };
  }
  if (cached.expiresAt <= Date.now()) {
    shardCache.delete(key);
    if (lastTouchedKey === key) {
      lastTouchedKey = null;
    }
    return { hit: false, shard: null };
  }
  // Refresh insertion order so the bounded cache evicts the least recently
  // used shard, not the oldest inserted one.
  shardCache.delete(key);
  shardCache.set(key, cached);
  return { hit: true, shard: cached };
}

function cacheShard(key: string, shard: CachedShard): void {
  shardCache.delete(key);
  while (shardCache.size >= VIEWED_FILES_PR_LIMIT) {
    const oldest = shardCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    shardCache.delete(oldest);
    if (lastTouchedKey === oldest) {
      lastTouchedKey = null;
    }
  }
  shard.expiresAt = Date.now() + VIEWED_FILES_CACHE_TTL_MS;
  shardCache.set(key, shard);
}

function materializePaths(shard: CachedShard): string[] {
  shard.paths ??= [...shard.pathSet];
  return shard.paths;
}

async function evictOverflowPrs(kv: ViewedFilesKv, currentKey: string | null): Promise<number> {
  const entries = await kv.listEntries(PR_REVIEW_VIEWED_KEY);
  const overflow = entries.length - VIEWED_FILES_PR_LIMIT;
  if (overflow <= 0) {
    return 0;
  }
  // Never evict the PR being toggled: same-millisecond writes can tie on
  // updatedAt, and losing the row just written would drop the toggle.
  const evictedKeys = entries
    .filter(entry => entry.k !== currentKey)
    .slice(0, overflow)
    .map(entry => entry.k);
  if (evictedKeys.length === 0) {
    return 0;
  }
  let evicted = 0;
  for (const evictedKey of evictedKeys) {
    // Drop the cache entry before touching disk so an evicted shard cannot be
    // served from memory until its TTL.
    shardCache.delete(evictedKey);
    if (lastTouchedKey === evictedKey) {
      lastTouchedKey = null;
    }
    // Delete path rows before the metadata row: a failed prefix delete leaves
    // the metadata row for the next eviction pass to retry instead of
    // stranding orphan rows that no scan would ever revisit.
    // eslint-disable-next-line no-await-in-loop -- each eviction is scoped to one PR prefix
    await kv.removeKeyPrefix(VIEWED_PATHS_SCOPE, viewedPathsPrefix(evictedKey));
    // eslint-disable-next-line no-await-in-loop -- delete metadata only after its path rows are gone
    await kv.removeItem(PR_REVIEW_VIEWED_KEY, evictedKey);
    evicted += 1;
  }
  return evicted;
}

async function writeMigratedShard(
  kv: ViewedFilesKv,
  key: string,
  entry: ViewedFileEntry
): Promise<boolean> {
  const generation = createGeneration();
  const generationPrefix = viewedGenerationPrefix(key, generation);
  try {
    await kv.removeKeyPrefix(VIEWED_PATHS_SCOPE, viewedPathsPrefix(key));
    if (entry.viewedPaths.length > 0) {
      await kv.setItems(
        VIEWED_PATHS_SCOPE,
        entry.viewedPaths.map(path => ({ k: `${generationPrefix}${path}`, value: '1' }))
      );
    }
    await kv.setItem(PR_REVIEW_VIEWED_KEY, key, metadataValue(entry.headSha, generation));
    return true;
  } catch {
    // The outer failure leaves the legacy map intact; sweep later.
    await removeGenerationPrefix(kv, generationPrefix);
    return false;
  }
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
      // Path rows must land before the compact metadata row so a partial
      // write leaves the legacy SecureStore map intact and retries.
      // eslint-disable-next-line no-await-in-loop -- per-key sequential writes keep the clear-epoch check between shards
      if (existing === null && !(await writeMigratedShard(kv, key, entry))) {
        return 'error';
      }
    }
    if (entries.length > 0) {
      const evicted = await evictOverflowPrs(kv, entries.at(-1)?.[0] ?? null);
      if (evicted > 0) {
        shardCache.clear();
        lastTouchedKey = null;
      }
    }
  } catch {
    return 'error';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  try {
    await deleteStoredValueWithRetry(PR_REVIEW_VIEWED_KEY);
  } catch {
    // The shards landed; record a durable marker so a failed legacy-key delete
    // cannot replay this map over newer shards on the next launch. If neither
    // marker store accepts it, fail closed instead of reporting success.
    if (!(await markLegacyMigration(kv))) {
      return 'error';
    }
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  legacyMigrationDone = true;
  return 'ok';
}

type LegacyMigrationMarkerStatus = 'present' | 'absent' | 'unreadable';

async function readLegacyMigrationMarker(kv: ViewedFilesKv): Promise<LegacyMigrationMarkerStatus> {
  const durable = await readPendingClearMarker(DURABLE_LEGACY_MIGRATION_MARKER_KEY);
  if (durable.status === 'unreadable') {
    // A marker that cannot be read cannot prove the legacy map was already
    // consumed; fail closed instead of replaying it over newer state.
    return 'unreadable';
  }
  if (durable.value !== null) {
    return 'present';
  }
  try {
    const fallback = await kv.getItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY);
    return fallback !== null ? 'present' : 'absent';
  } catch {
    return 'unreadable';
  }
}

async function markLegacyMigration(kv: ViewedFilesKv | null): Promise<boolean> {
  if (await writePendingClearMarker(DURABLE_LEGACY_MIGRATION_MARKER_KEY)) {
    return true;
  }
  if (!kv) {
    return false;
  }
  try {
    await kv.setItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

// Persists the clear fence in the durable SecureStore marker, falling back to
// a separate encrypted-KV scope when the keychain refuses the write. The
// fence scope survives `clearScope(PR_REVIEW_VIEWED_KEY)`, so a failed scope
// clear cannot delete the record that proves it failed.
function writeClearFence(kv: ViewedFilesKv | null): Promise<boolean> {
  return chainSave(CLEAR_FENCE_CHAIN_KEY, async () => {
    if (await writePendingClearMarker(CLEAR_PENDING_MARKER_KEY)) {
      return true;
    }
    if (!kv) {
      return false;
    }
    try {
      await kv.setItem(CLEAR_FENCE_SCOPE, CLEAR_FENCE_KEY, '1');
      return true;
    } catch {
      return false;
    }
  });
}

type ClearFenceStatus = 'present' | 'absent' | 'unreadable';

async function readClearFence(kv: ViewedFilesKv | null): Promise<ClearFenceStatus> {
  const durable = await readPendingClearMarker(CLEAR_PENDING_MARKER_KEY);
  if (durable.status === 'unreadable') {
    return 'unreadable';
  }
  if (durable.value !== null) {
    return 'present';
  }
  if (!kv) {
    return 'absent';
  }
  try {
    const fallback = await kv.getItem(CLEAR_FENCE_SCOPE, CLEAR_FENCE_KEY);
    return fallback !== null ? 'present' : 'absent';
  } catch {
    return 'unreadable';
  }
}

// Removes both fence stores and reports whether both removals landed. A clear
// that successfully deleted its data but could not remove the fence leaves the
// marker for the next launch's reconciliation instead of failing the clear.
// Runs on the fence queue so a clear's new fence write and a read-side removal
// are ordered; when `guardEpoch` is provided the removal also aborts if a later
// account-boundary clear started, so stale reconciliation never removes a newer
// clear's fence.
function clearClearFence(kv: ViewedFilesKv | null, guardEpoch?: number): Promise<boolean> {
  return chainSave(CLEAR_FENCE_CHAIN_KEY, async () => {
    const fenceIsStale = (): boolean => guardEpoch !== undefined && guardEpoch !== clearEpoch;
    if (fenceIsStale()) {
      return false;
    }
    const durable = await readPendingClearMarker(CLEAR_PENDING_MARKER_KEY);
    if (fenceIsStale()) {
      return false;
    }
    if (durable.status === 'unreadable') {
      return false;
    }
    if (!kv) {
      // Without KV we cannot inspect or clear the fallback fence. A durable
      // fence that survived a failed KV clear still guards shards we cannot
      // verify, so leave it for a launch where encrypted KV loads.
      return durable.value === null;
    }
    let fencePresent = false;
    try {
      fencePresent = (await kv.getItem(CLEAR_FENCE_SCOPE, CLEAR_FENCE_KEY)) !== null;
    } catch {
      return false;
    }
    if (fenceIsStale()) {
      return false;
    }
    let durableCleared = true;
    if (durable.value !== null) {
      durableCleared = await deletePendingClearMarker(CLEAR_PENDING_MARKER_KEY);
    }
    if (fenceIsStale()) {
      return false;
    }
    if (!fencePresent) {
      return durableCleared;
    }
    try {
      await kv.clearScope(CLEAR_FENCE_SCOPE);
      return durableCleared;
    } catch {
      return false;
    }
  });
}

type ClearedScopeStatus = 'empty' | 'non-empty' | 'unreadable';

// Proves whether a fence-protected clear actually landed: no shard survived in
// the KV scope and no legacy map survived in SecureStore. Without KV the shard
// scope cannot be inspected, and any read failure cannot prove the previous
// account's data is gone; both report `unreadable` so callers fail closed
// transiently instead of latching or removing the fence.
async function clearedScopeStatus(kv: ViewedFilesKv | null): Promise<ClearedScopeStatus> {
  if (!kv) {
    return 'unreadable';
  }
  try {
    const entries = await kv.listEntries(PR_REVIEW_VIEWED_KEY);
    if (entries.length > 0) {
      return 'non-empty';
    }
    const pathEntries = await kv.listEntries(VIEWED_PATHS_SCOPE);
    if (pathEntries.length > 0) {
      return 'non-empty';
    }
  } catch {
    return 'unreadable';
  }
  const legacy = await readStoredValueForUpdate(PR_REVIEW_VIEWED_KEY);
  if (legacy.status === 'unreadable') {
    return 'unreadable';
  }
  return legacy.value === null || legacy.value.length === 0 ? 'empty' : 'non-empty';
}

function isClearLatched(): boolean {
  return clearBlocked;
}

async function reconcileClearFence(
  startClearEpoch: number,
  kv: ViewedFilesKv | null
): Promise<boolean> {
  const fence = await readClearFence(kv);
  if (startClearEpoch !== clearEpoch) {
    return true;
  }
  if (fence === 'unreadable') {
    // The fence cannot prove the previous clear landed; fail closed and retry
    // the read on a later call.
    return true;
  }
  if (fence === 'absent') {
    clearMarkerChecked = true;
    return false;
  }
  // A fence survived. If the data it guarded is actually gone, the clear
  // landed (only its marker outlived it) and the stale fence must not block
  // the next account's reads; remove it and continue.
  const cleared = await clearedScopeStatus(kv);
  if (startClearEpoch !== clearEpoch) {
    return true;
  }
  if (clearBlocked || clearMarkerChecked) {
    // Another path settled the fence while this check awaited the scope; do
    // not latch blocked based on state published after that settlement.
    return clearBlocked;
  }
  if (cleared === 'unreadable') {
    // A transient read failure cannot prove the fence stale: fail closed now
    // and retry on a later call instead of latching this process blocked.
    return true;
  }
  if (cleared === 'non-empty') {
    clearBlocked = true;
    clearMarkerChecked = true;
    return true;
  }
  if (!(await clearClearFence(kv, startClearEpoch))) {
    // The fence could not be removed, so writes must stay blocked and a later
    // call must retry removal instead of treating the fence as checked.
    return true;
  }
  if (startClearEpoch !== clearEpoch) {
    return true;
  }
  clearMarkerChecked = true;
  return false;
}

async function trackClearFenceReconciliation(entry: ClearFenceReconciliation): Promise<boolean> {
  try {
    return await entry.promise;
  } finally {
    if (clearFenceReconciliation === entry) {
      clearFenceReconciliation = null;
    }
  }
}

function isClearBlocked(startClearEpoch: number, kv: ViewedFilesKv | null): Promise<boolean> {
  if (startClearEpoch !== clearEpoch || clearBlocked) {
    return Promise.resolve(true);
  }
  if (clearMarkerChecked) {
    return Promise.resolve(false);
  }
  const inFlight = clearFenceReconciliation;
  if (inFlight?.epoch === clearEpoch) {
    return inFlight.promise;
  }
  const entry: ClearFenceReconciliation = {
    epoch: clearEpoch,
    promise: reconcileClearFence(startClearEpoch, kv),
  };
  clearFenceReconciliation = entry;
  return trackClearFenceReconciliation(entry);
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
  if (await isClearBlocked(startClearEpoch, kv)) {
    return 'error';
  }
  const marker = await readLegacyMigrationMarker(kv);
  if (marker === 'unreadable') {
    return 'error';
  }
  if (marker === 'present') {
    // A previous run migrated this map (and its legacy-key delete failed):
    // never replay the lingering legacy copy over newer shards.
    legacyMigrationDone = true;
    return 'ok';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  const map = parseMap(read.value);
  return chainSave(PR_REVIEW_VIEWED_KEY, (): Promise<LegacyMigrationStatus> =>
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
  if (await isClearBlocked(startClearEpoch, kv)) {
    return 'error';
  }
  const marker = await readLegacyMigrationMarker(kv);
  if (marker === 'unreadable') {
    return 'error';
  }
  if (marker === 'present') {
    legacyMigrationDone = true;
    return 'ok';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  return writeLegacyMapToKv(kv, parseMap(read.value), startClearEpoch);
}

export async function getViewedFiles(ref: ViewedFilesRef, headSha: string): Promise<string[]> {
  if (clearsInFlight > 0 || clearBlocked) {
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
  if (await isClearBlocked(startClearEpoch, kv)) {
    return [];
  }
  if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
    return [];
  }
  const pathsFor = (shard: CachedShard): string[] =>
    shard.headSha === headSha ? materializePaths(shard) : [];
  for (let attempt = 0; attempt < SHARD_READ_MAX_ATTEMPTS; attempt += 1) {
    if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
      return [];
    }
    const cached = readCachedShard(key);
    if (cached.hit && cached.shard) {
      return pathsFor(cached.shard);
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
    const parsed = parseStoredEntry(raw);
    let shard: CachedShard | null = null;
    if (parsed === null) {
      shard = {
        headSha: null,
        pathSet: new Set(),
        paths: [],
        generation: null,
        legacyBlob: false,
        expiresAt: 0,
      };
    } else if (parsed.kind === 'legacy') {
      shard = {
        headSha: parsed.headSha,
        pathSet: new Set(parsed.viewedPaths),
        paths: parsed.viewedPaths,
        generation: null,
        legacyBlob: true,
        expiresAt: 0,
      };
    } else if (parsed.headSha !== headSha) {
      // Stored compact shard belongs to a different headSha. Do not cache an
      // empty shard under the stored SHA: a later read or toggle for that SHA
      // must still load its path rows. If a write landed mid-read, leaving
      // `shard` null retries the read on the next iteration.
      if (writeEpochBefore === writeEpoch) {
        return [];
      }
    } else {
      const rowPrefix =
        parsed.generation === null
          ? viewedPathsPrefix(key)
          : viewedGenerationPrefix(key, parsed.generation);
      let paths: string[] = [];
      try {
        // eslint-disable-next-line no-await-in-loop -- retry cadence: the path listing must settle before the epoch check
        const rowKeys = await kv.listKeysByPrefix(VIEWED_PATHS_SCOPE, rowPrefix);
        paths = rowKeys
          .filter(
            rowKey =>
              parsed.generation !== null ||
              !rowKey.slice(rowPrefix.length).startsWith(PATH_GENERATION_MARKER)
          )
          .map(rowKey => rowKey.slice(rowPrefix.length));
      } catch {
        return [];
      }
      if (startClearEpoch !== clearEpoch || clearsInFlight > 0) {
        return [];
      }
      if (writeEpochBefore === writeEpoch) {
        shard = {
          headSha: parsed.headSha,
          pathSet: new Set(paths),
          paths,
          generation: parsed.generation,
          legacyBlob: false,
          expiresAt: 0,
        };
        cacheShard(key, shard);
        return paths;
      }
    }
    if (shard !== null && writeEpochBefore === writeEpoch) {
      cacheShard(key, shard);
      return pathsFor(shard);
    }
    // A toggle (possibly with eviction) published a newer shard while this
    // cold read was in flight. Do not cache or return the pre-write value:
    // consult the cache or re-read on the next iteration.
  }
  const cached = readCachedShard(key);
  return cached.hit && cached.shard ? pathsFor(cached.shard) : [];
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

type ShardWriteResult = 'ok' | 'failed' | 'cleared';

// Writes every path row before the compact metadata row. A failure leaves the
// prior legacy blob (or prior metadata) in place so the next toggle retries
// the full rewrite without losing the set.
type ShardWriteArgs = {
  key: string;
  headSha: string;
  pathSet: Set<string>;
  startClearEpoch: number;
};

async function writeFullShard(
  kv: ViewedFilesKv,
  { key, headSha, pathSet, startClearEpoch, generation }: ShardWriteArgs & { generation: string }
): Promise<ShardWriteResult> {
  const generationPrefix = viewedGenerationPrefix(key, generation);
  try {
    if (pathSet.size > 0) {
      await kv.setItems(
        VIEWED_PATHS_SCOPE,
        [...pathSet].map(path => ({ k: `${generationPrefix}${path}`, value: '1' }))
      );
      if (startClearEpoch !== clearEpoch) {
        return 'cleared';
      }
    }
    // The metadata swap is the commit point: before it the prior metadata
    // still references its own generation, so a failure never truncates the
    // previously readable set.
    await kv.setItem(PR_REVIEW_VIEWED_KEY, key, metadataValue(headSha, generation));
  } catch {
    await removeGenerationPrefix(kv, generationPrefix);
    return 'failed';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  await sweepStalePathRows(kv, key, generation);
  return 'ok';
}

// Brand-new or SHA-reset shard: write the new generation's single path row,
// swap the metadata row to commit it, then sweep stale generations.
type FreshShardWriteArgs = {
  key: string;
  path: string;
  headSha: string;
  startClearEpoch: number;
};

async function writeFreshShard(
  kv: ViewedFilesKv,
  { key, path, headSha, startClearEpoch, generation }: FreshShardWriteArgs & { generation: string }
): Promise<ShardWriteResult> {
  const generationPrefix = viewedGenerationPrefix(key, generation);
  try {
    await kv.setItem(VIEWED_PATHS_SCOPE, `${generationPrefix}${path}`, '1');
    if (startClearEpoch !== clearEpoch) {
      return 'cleared';
    }
    // Commit by swapping the metadata row; any prior generation stays readable
    // until this write succeeds.
    await kv.setItem(PR_REVIEW_VIEWED_KEY, key, metadataValue(headSha, generation));
  } catch {
    await removeGenerationPrefix(kv, generationPrefix);
    return 'failed';
  }
  if (startClearEpoch !== clearEpoch) {
    return 'ok';
  }
  await sweepStalePathRows(kv, key, generation);
  return 'ok';
}

async function touchMetadataRow(
  kv: ViewedFilesKv,
  key: string,
  metadata: { headSha: string; generation: string | null }
): Promise<boolean> {
  try {
    await kv.setItem(
      PR_REVIEW_VIEWED_KEY,
      key,
      metadataValue(metadata.headSha, metadata.generation)
    );
    return true;
  } catch {
    return false;
  }
}

// Runs the bounded L2 LRU trim after a successful metadata write. Failures
// drop the fast path so the next toggle retries the check.
type EvictAfterTouchResult = 'ok' | 'evicted' | 'failed';

async function evictAfterTouch(
  kv: ViewedFilesKv,
  key: string,
  startClearEpoch: number
): Promise<EvictAfterTouchResult> {
  try {
    const evicted = await evictOverflowPrs(kv, key);
    if (startClearEpoch !== clearEpoch) {
      return 'failed';
    }
    if (evicted > 0) {
      shardCache.clear();
      lastTouchedKey = null;
      return 'evicted';
    }
    lastTouchedKey = key;
    return 'ok';
  } catch {
    // A partially completed eviction may have removed rows for keys still in
    // the cache; drop it rather than serving an evicted shard until TTL.
    shardCache.clear();
    lastTouchedKey = null;
    return 'failed';
  }
}

type ShardFinishArgs = {
  key: string;
  shard: CachedShard;
  startClearEpoch: number;
};

async function finishFullWrite(
  kv: ViewedFilesKv,
  { key, shard, startClearEpoch }: ShardFinishArgs
): Promise<void> {
  const headSha = shard.headSha;
  if (headSha === null) {
    return;
  }
  const generation = createGeneration();
  const result = await writeFullShard(kv, {
    key,
    headSha,
    pathSet: shard.pathSet,
    startClearEpoch,
    generation,
  });
  if (result === 'cleared') {
    return;
  }
  if (result === 'failed') {
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    shard.legacyBlob = true;
    lastTouchedKey = null;
    cacheShard(key, shard);
    writeEpoch += 1;
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  shard.generation = generation;
  shard.legacyBlob = false;
  await evictAfterTouch(kv, key, startClearEpoch);
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  cacheShard(key, shard);
  writeEpoch += 1;
}

type FreshShardFinishArgs = ShardFinishArgs & { path: string };

async function finishFreshWrite(
  kv: ViewedFilesKv,
  { key, shard, path, startClearEpoch }: FreshShardFinishArgs
): Promise<void> {
  const headSha = shard.headSha;
  if (headSha === null) {
    return;
  }
  const generation = createGeneration();
  const result = await writeFreshShard(kv, {
    key,
    path,
    headSha,
    startClearEpoch,
    generation,
  });
  if (result === 'cleared') {
    return;
  }
  if (result === 'failed') {
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    shard.legacyBlob = true;
    lastTouchedKey = null;
    cacheShard(key, shard);
    writeEpoch += 1;
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  shard.generation = generation;
  shard.legacyBlob = false;
  await evictAfterTouch(kv, key, startClearEpoch);
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  cacheShard(key, shard);
  writeEpoch += 1;
}

type ShardToggleArgs = ShardFinishArgs & { input: ToggleViewedFileInput };

async function toggleWarmCachedShard(
  kv: ViewedFilesKv,
  { key, shard, input, startClearEpoch }: ShardToggleArgs
): Promise<void> {
  const { headSha, path } = input;
  if (shard.headSha !== headSha) {
    shard.headSha = headSha;
    shard.pathSet = new Set([path]);
    shard.paths = null;
    await (shard.legacyBlob
      ? finishFullWrite(kv, { key, shard, startClearEpoch })
      : finishFreshWrite(kv, { key, shard, path, startClearEpoch }));
    return;
  }
  const existed = shard.pathSet.has(path);
  if (existed) {
    shard.pathSet.delete(path);
  } else {
    shard.pathSet.add(path);
  }
  shard.paths = null;

  if (shard.legacyBlob) {
    await finishFullWrite(kv, { key, shard, startClearEpoch });
    return;
  }

  const pathRow = viewedPathRowKeyFor(key, path, shard.generation);
  try {
    await (existed
      ? kv.removeItem(VIEWED_PATHS_SCOPE, pathRow)
      : kv.setItem(VIEWED_PATHS_SCOPE, pathRow, '1'));
  } catch {
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    // Disk path rows may no longer match memory; rewrite the full set before
    // replacing metadata on the next toggle.
    shard.legacyBlob = true;
    lastTouchedKey = null;
    cacheShard(key, shard);
    writeEpoch += 1;
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  if (lastTouchedKey === key) {
    cacheShard(key, shard);
    writeEpoch += 1;
    return;
  }
  if (!(await touchMetadataRow(kv, key, { headSha, generation: shard.generation }))) {
    lastTouchedKey = null;
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    cacheShard(key, shard);
    writeEpoch += 1;
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  await evictAfterTouch(kv, key, startClearEpoch);
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  cacheShard(key, shard);
  writeEpoch += 1;
}

// Cold-cache toggle against compact metadata with a matching SHA: inspect and
// mutate only the single path row, without loading the rest of the set or
// publishing a partial cache entry.
type ColdCompactToggleArgs = {
  key: string;
  headSha: string;
  path: string;
  generation: string | null;
  startClearEpoch: number;
};

async function toggleColdCompactShard(
  kv: ViewedFilesKv,
  { key, headSha, path, generation, startClearEpoch }: ColdCompactToggleArgs
): Promise<void> {
  const pathRow = viewedPathRowKeyFor(key, path, generation);
  let present = false;
  try {
    present = (await kv.getItem(VIEWED_PATHS_SCOPE, pathRow)) !== null;
  } catch {
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  try {
    await (present
      ? kv.removeItem(VIEWED_PATHS_SCOPE, pathRow)
      : kv.setItem(VIEWED_PATHS_SCOPE, pathRow, '1'));
  } catch {
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  writeEpoch += 1;
  // A concurrent cold read may have cached the pre-toggle path set before the
  // epoch bump; drop it so later reads observe the committed mutation.
  shardCache.delete(key);
  if (lastTouchedKey === key) {
    return;
  }
  if (!(await touchMetadataRow(kv, key, { headSha, generation }))) {
    lastTouchedKey = null;
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
  const evictResult = await evictAfterTouch(kv, key, startClearEpoch);
  // Only an eviction needs the extra bump: a cold read that raced with it must
  // not re-cache an evicted PR using the pre-eviction epoch. Bumping on every
  // touch would starve unrelated cold reads' retry budget.
  if (evictResult !== 'ok') {
    writeEpoch += 1;
  }
}

async function applyToggleToColdShard(
  kv: ViewedFilesKv,
  { key, shard, input, startClearEpoch }: ShardToggleArgs
): Promise<void> {
  const { headSha, path } = input;
  if (shard.headSha !== headSha) {
    shard.headSha = headSha;
    shard.pathSet = new Set([path]);
  } else if (shard.pathSet.has(path)) {
    shard.pathSet.delete(path);
  } else {
    shard.pathSet.add(path);
  }
  shard.paths = null;
  await (shard.legacyBlob
    ? finishFullWrite(kv, { key, shard, startClearEpoch })
    : finishFreshWrite(kv, { key, shard, path, startClearEpoch }));
}

export async function toggleViewedFile(input: ToggleViewedFileInput): Promise<void> {
  // Capture the account-boundary epoch synchronously so a clear queued behind
  // this toggle makes it abort before it reads or writes anything.
  const startClearEpoch = clearEpoch;
  const { headSha, path } = input;
  if (clearBlocked) {
    return;
  }
  await writeAccountMetadata(PR_REVIEW_VIEWED_KEY, async () => {
    if (startClearEpoch !== clearEpoch || clearBlocked) {
      return;
    }
    const kv = await loadKv();
    if (startClearEpoch !== clearEpoch || isClearLatched()) {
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
    if (await isClearBlocked(startClearEpoch, kv)) {
      return;
    }
    if (startClearEpoch !== clearEpoch) {
      return;
    }
    const key = viewedFilesKey(input);
    const cached = readCachedShard(key);
    if (cached.hit && cached.shard) {
      await toggleWarmCachedShard(kv, {
        key,
        shard: cached.shard,
        input,
        startClearEpoch,
      });
      return;
    }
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
    const parsed = parseStoredEntry(raw);
    if (parsed?.kind === 'compact' && parsed.headSha === headSha) {
      await toggleColdCompactShard(kv, {
        key,
        headSha,
        path,
        generation: parsed.generation,
        startClearEpoch,
      });
      return;
    }
    let shard: CachedShard = {
      headSha: null,
      pathSet: new Set(),
      paths: [],
      generation: null,
      legacyBlob: false,
      expiresAt: 0,
    };
    if (parsed?.kind === 'legacy') {
      shard = {
        headSha: parsed.headSha,
        pathSet: new Set(parsed.viewedPaths),
        paths: parsed.viewedPaths,
        generation: null,
        legacyBlob: true,
        expiresAt: 0,
      };
    } else if (parsed?.kind === 'compact') {
      shard = {
        headSha: parsed.headSha,
        pathSet: new Set(),
        paths: [],
        generation: parsed.generation,
        legacyBlob: true,
        expiresAt: 0,
      };
    }
    await applyToggleToColdShard(kv, { key, shard, input, startClearEpoch });
  });
}

async function getViewedFilesFromLegacyFallback(
  ref: ViewedFilesRef,
  headSha: string,
  startClearEpoch: number
): Promise<string[]> {
  if (startClearEpoch !== clearEpoch || clearsInFlight > 0 || clearBlocked) {
    return [];
  }
  if (await isClearBlocked(startClearEpoch, null)) {
    return [];
  }
  if (startClearEpoch !== clearEpoch || clearsInFlight > 0 || isClearLatched()) {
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
  if (clearBlocked || (await isClearBlocked(startClearEpoch, null))) {
    return;
  }
  if (startClearEpoch !== clearEpoch) {
    return;
  }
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
      // eslint-disable-next-line no-await-in-loop -- the path scope clears alongside the metadata scope
      await kv.clearScope(VIEWED_PATHS_SCOPE);
      return;
    } catch {
      // eslint-disable-next-line no-await-in-loop -- backoff between attempts
      await delayMs(retryDelayMs);
    }
  }
  await kv.clearScope(PR_REVIEW_VIEWED_KEY);
  await kv.clearScope(VIEWED_PATHS_SCOPE);
}

export async function clearViewedFiles(): Promise<void> {
  // Fence first: a concurrent getViewedFiles must not return the prior
  // account's paths (or publish a read of the not-yet-deleted value) while
  // deletion is in flight.
  clearsInFlight += 1;
  clearEpoch += 1;
  clearMarkerChecked = false;
  clearFenceReconciliation = null;
  shardCache.clear();
  lastTouchedKey = null;
  legacyFallbackMap = {};
  legacyMigrationDone = true;
  try {
    // Clearing the encrypted-KV scope and deleting any legacy SecureStore key
    // share one chain slot, so an in-flight toggle ahead of this clear lands
    // before the delete and a toggle behind it can never resurrect old data.
    await chainSave(PR_REVIEW_VIEWED_KEY, async () => {
      shardCache.clear();
      lastTouchedKey = null;
      legacyFallbackMap = {};
      const kv = await loadKv();
      const failures: Error[] = [];
      let legacyDeleteFailed = false;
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
        legacyDeleteFailed = true;
      }
      shardCache.clear();
      legacyFallbackMap = {};
      const failure = failures.at(0);
      if (failure !== undefined) {
        // Fail closed in this process and persist the fence for the next
        // launch: the surviving shards belong to the cleared account, and a
        // surviving legacy map must never migrate into the cleared scope.
        clearBlocked = true;
        clearMarkerChecked = true;
        const clearFencePersisted = await writeClearFence(kv);
        let legacyMarkerPersisted = true;
        if (legacyDeleteFailed) {
          // A surviving legacy map must never migrate into the cleared scope;
          // record its consumption in both marker stores.
          legacyMarkerPersisted = await markLegacyMigration(kv);
        }
        if (!clearFencePersisted || !legacyMarkerPersisted) {
          captureTelemetry({
            error: new Error('viewed-files clear fence could not be persisted'),
            level: 'warning',
            tags: {
              'error.subsystem': 'pr-review-viewed-files',
              'error.operation': 'clear-fence',
            },
          });
        }
        captureTelemetry({
          error: failure,
          level: 'warning',
          tags: { 'error.subsystem': 'pr-review-viewed-files', 'error.operation': 'clear' },
        });
        throw failure;
      }
      // Both durable deletions landed; release the fence and remove its
      // markers. A refused marker removal leaves the fence in place, so the
      // fence check stays unchecked: the next read or toggle retries removal
      // and no new shard is written under the surviving fence.
      const fenceCleared = await clearClearFence(kv);
      clearBlocked = false;
      clearMarkerChecked = fenceCleared;
      if (!fenceCleared) {
        captureTelemetry({
          error: new Error('viewed-files clear fence could not be removed'),
          level: 'warning',
          tags: { 'error.subsystem': 'pr-review-viewed-files', 'error.operation': 'clear-fence' },
        });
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
  lastTouchedKey = null;
  legacyFallbackMap = null;
  legacyMigrationDone = false;
  legacyMigrationPromise = null;
  clearBlocked = false;
  clearMarkerChecked = false;
  clearFenceReconciliation = null;
  clearEpoch += 1;
  writeEpoch += 1;
}
