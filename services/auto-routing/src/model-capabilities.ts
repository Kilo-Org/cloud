import { formatError } from '@kilocode/worker-utils';
import { getWorkerDb, modelStats } from '@kilocode/db';
import { inArray } from 'drizzle-orm';
import { getRoutingTable } from './routing-table';
import {
  DEFAULT_AUTO_ROUTER,
  foldInputModalities,
  MODEL_CAPABILITIES_KV_KEY,
  ModelCapabilitiesCacheRowSchema,
  type AutoRouter,
  type ModelCapabilitiesCacheRow,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';

// Capability snapshot for a single model. `inputModalities` is the synonym-
// folded set (e.g. an `image_url` row is mapped to `image` so callers do not
// have to know the original vocabulary). `contextLength` is the published
// maximum input tokens, or `null` when the row is missing the column.
// `isActive` is the model_stats soft-active flag; null when unknown/absent.
export type ModelCapabilities = {
  inputModalities: ReadonlySet<string>;
  contextLength: number | null;
  isActive: boolean | null;
};

// An empty Map signals "no capability data" to callers: a request carrying
// `requiredInputModalities` fails closed, a request with only a token
// estimate proceeds unfiltered. A missing key for a specific model id
// carries the same meaning for that model.
export type ModelCapabilitiesMap = ReadonlyMap<string, ModelCapabilities>;

// Modality folding uses the shared INPUT_MODALITY_SYNONYMS map from
// @kilocode/auto-routing-contracts so worker capability filtering, request
// modality detection, and web coverage warnings share one vocabulary.

// CACHE LAYOUT
//
// Capability rows used to live in one JSON union keyed by `openrouter_id`
// (`model_capabilities_v2`). Every cold read had to parse and validate the
// whole union, and every partial fill copied and rewrote it, so concurrent
// fills based on the same snapshot lost each other's rows.
//
// The writable cache is now a fixed-size set of single-row slots
// (`model_capabilities_v3_slot_<n>`). A slot is selected by a stable hash of
// the model id and stores the exact model id alongside the row. A slot that
// holds a different id is a collision and therefore a miss, never another
// model's capabilities. Fills only touch the slots for the ids being
// resolved, so unrelated fills cannot overwrite each other.
//
// `model_capabilities_v2` remains readable as a read-only fallback for
// rolling deployments and frozen router snapshots. Rows are read from it
// only for missing slots, validated individually, and migrated into v3 slots
// without extending the legacy key's original expiry. Ordinary reads/fills
// never write or rewrite the legacy union; once it expires it is ignored.
//
// A row with `absent: true` is a tombstone: the id has no `model_stats` row
// (direct BYOK ids never appear in the OpenRouter sync). Tombstones expire
// with the KV TTL, so an id that later gains a row is picked up within the
// hour. The 60s in-memory TTL bounds the same fetch across requests within a
// warm isolate.
const MODEL_CAPABILITIES_IN_MEMORY_TTL_MS = 60_000;
const MODEL_CAPABILITIES_KV_TTL_SECONDS = 3_600;
const MODEL_CAPABILITIES_SLOT_COUNT = 2_048;
const MODEL_CAPABILITIES_SLOT_KEY_PREFIX = 'model_capabilities_v3_slot_';
const MODEL_CAPABILITIES_INVALIDATED_KEY_PREFIX = 'model_capabilities_v3_invalidated_';

// KV accepts at most 100 keys per bulk read. Writes and deletes are also
// bounded so a large routing table cannot fan out an unbounded number of
// simultaneous operations inside one request's budget.
const KV_BULK_READ_LIMIT = 100;
const KV_OPERATION_CONCURRENCY = 8;

// Ceiling on isolate-local rows. Slots are fixed-size in KV; this bounds the
// in-memory mirror even when many custom pools are seen in one warm isolate.
const MODEL_CAPABILITIES_LOCAL_MAX_ENTRIES = 5_000;
const MODEL_CAPABILITIES_FETCH_TRACKING_MAX_ENTRIES = 10_000;

// Hard ceiling for the whole lookup (in-memory check + KV read + DB query).
// 500ms leaves headroom inside the gateway's 5s /decide budget when other
// steps are slow; the `statement_timeout: 2_000` on the Postgres side alone
// could otherwise let a slow-failing Hyperdrive connection eat the entire
// request budget.
const MODEL_CAPABILITIES_LOOKUP_BUDGET_MS = 500;

// KV rejects a TTL under 60s. A migrated legacy row that close to expiry is
// not written to a slot; it can still be served for this request.
const KV_MINIMUM_TTL_SECONDS = 60;

// Invalidation must not wait forever for a KV put that never settles. After
// this bound the deletes still run; a pre-invalidation write that lands later
// carries a `writtenAt` older than the invalidation timestamp and is ignored.
const MODEL_CAPABILITIES_INVALIDATION_WRITE_TIMEOUT_MS = 1_000;

// Remember invalidated ids long enough to cover the maximum lifetime of any
// slot a stale writer could recreate (twice the KV TTL for clock skew).
const MODEL_CAPABILITIES_INVALIDATION_RETENTION_MS = MODEL_CAPABILITIES_KV_TTL_SECONDS * 1_000 * 2;
const MODEL_CAPABILITIES_INVALIDATION_TTL_SECONDS = Math.ceil(
  MODEL_CAPABILITIES_INVALIDATION_RETENTION_MS / 1_000
);
const MODEL_CAPABILITIES_INVALIDATED_IDS_MAX = 10_000;

type ModelCapabilitiesEnv = Pick<Env, 'AUTO_ROUTING_CONFIG' | 'HYPERDRIVE' | 'BENCHMARK_SERVICE'>;

const TOMBSTONE: ModelCapabilitiesCacheRow = {
  inputModalities: [],
  contextLength: null,
  isActive: null,
  absent: true,
};

type SlotPayload = {
  modelId: string;
  row: ModelCapabilitiesCacheRow;
};

type LocalRowEntry = {
  row: ModelCapabilitiesCacheRow;
  materialized: ModelCapabilities | null;
  expiresAt: number;
  fetchSequence: number;
};

type InvalidationPayload = {
  modelId: string;
  invalidatedAt: number;
};

type LegacyCacheEntry = {
  expiresAt: number;
  writtenAt: number;
  parsed: Record<string, unknown> | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRow(row: ModelCapabilitiesCacheRow): ModelCapabilitiesCacheRow {
  return {
    inputModalities: row.inputModalities,
    contextLength: row.contextLength,
    isActive: row.isActive ?? null,
    ...(row.absent === true ? { absent: true } : {}),
  };
}

// Stable slot selection for a model id (FNV-1a over UTF-16 code units). The
// exact id is stored with the row so a collision is detected as a miss.
function modelCapabilitySlot(modelId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < modelId.length; i++) {
    hash ^= modelId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % MODEL_CAPABILITIES_SLOT_COUNT;
}

function slotKeyForSlot(slot: number): string {
  return `${MODEL_CAPABILITIES_SLOT_KEY_PREFIX}${slot}`;
}

function slotKeyForModelId(modelId: string): string {
  return slotKeyForSlot(modelCapabilitySlot(modelId));
}

function invalidationKeyForModelId(modelId: string): string {
  return `${MODEL_CAPABILITIES_INVALIDATED_KEY_PREFIX}${modelId}`;
}

// Isolate-local cache. Rows are cached individually so a fill only adds the
// rows it resolved. Previously returned maps are never mutated: any change to
// the non-tombstone set builds a fresh Map and leaves older maps untouched.
let localCacheEpoch = 0;
let localFetchSequence = 0;
let localMapRevision = 0;
let localLastStoreTime = 0;
let lastInvalidatedAt = 0;
let localRows = new Map<string, LocalRowEntry>();
let localMapCache: { revision: number; map: Map<string, ModelCapabilities> } | null = null;
// Highest fetch sequence started in this isolate for each model id. Publishing
// checks this (alongside local rows) before writing a slot so a stale fill from
// an older request cannot overwrite newer data already resolved in this
// isolate. Cross-isolate last-writer-wins ordering is handled by the persisted
// invalidation timestamps and `writtenAt` ordering instead.
let latestModelFetchSequence = new Map<string, number>();
// Ids explicitly invalidated in this isolate, mapped to the invalidation
// timestamp. A matching timestamp is also persisted in KV so every isolate can
// reject slot rows written before the invalidation. Local tracking also
// prevents an in-isolate fallback from reading a legacy value that another
// writer recreated. Entries are time-pruned and bounded so repeated
// invalidations do not grow the map without limit.
let invalidatedModelIds = new Map<string, number>();
let legacyCache: LegacyCacheEntry | null = null;
const pendingKvWrites = new Set<Promise<unknown>>();

// Rows are inserted with non-decreasing expiry so the oldest entry is always
// at the front of the Map. Pruning only pops expired entries from the front
// instead of scanning the whole cache on every warm hit.
function pruneLocalRows(now: number): void {
  let mapChanged = false;
  while (localRows.size > 0) {
    const first = localRows.entries().next().value;
    if (first === undefined) break;
    const [id, entry] = first;
    if (entry.expiresAt > now) break;
    if (entry.materialized !== null) mapChanged = true;
    localRows.delete(id);
  }
  if (mapChanged) {
    localMapRevision += 1;
    localMapCache = null;
  }
}

function hasFreshLocalRow(id: string, now: number): boolean {
  const entry = localRows.get(id);
  if (!entry) return false;
  if (entry.expiresAt > now) return true;
  if (entry.materialized !== null) {
    localMapRevision += 1;
    localMapCache = null;
  }
  localRows.delete(id);
  return false;
}

function trackModelFetchSequence(id: string, fetchSequence: number): void {
  const existing = latestModelFetchSequence.get(id);
  if (existing !== undefined && existing >= fetchSequence) return;
  latestModelFetchSequence.delete(id);
  while (latestModelFetchSequence.size >= MODEL_CAPABILITIES_FETCH_TRACKING_MAX_ENTRIES) {
    const oldest = latestModelFetchSequence.keys().next().value;
    if (oldest === undefined) break;
    latestModelFetchSequence.delete(oldest);
  }
  latestModelFetchSequence.set(id, fetchSequence);
}

function hasNewerTrackedFetch(id: string, fetchSequence: number): boolean {
  const tracked = latestModelFetchSequence.get(id);
  if (tracked !== undefined && tracked > fetchSequence) return true;
  const existing = localRows.get(id);
  return existing !== undefined && existing.fetchSequence > fetchSequence;
}

function storeLocalRow(
  id: string,
  row: ModelCapabilitiesCacheRow,
  materialized: ModelCapabilities | null,
  now: number,
  fetchSequence: number
): void {
  if (hasNewerTrackedFetch(id, fetchSequence)) return;
  const existing = localRows.get(id);
  if (existing) localRows.delete(id);
  const storeTime = Math.max(now, localLastStoreTime);
  localLastStoreTime = storeTime;
  localRows.set(id, {
    row,
    materialized,
    expiresAt: storeTime + MODEL_CAPABILITIES_IN_MEMORY_TTL_MS,
    fetchSequence,
  });
  let mapChanged =
    materialized !== null || (existing !== undefined && existing.materialized !== null);
  if (localRows.size > MODEL_CAPABILITIES_LOCAL_MAX_ENTRIES) {
    const oldest = localRows.keys().next().value;
    if (oldest !== undefined) {
      const evicted = localRows.get(oldest);
      if (evicted !== undefined && evicted.materialized !== null) mapChanged = true;
      localRows.delete(oldest);
    }
  }
  if (mapChanged) {
    localMapRevision += 1;
    localMapCache = null;
  }
}

function getLocalMap(now: number): Map<string, ModelCapabilities> {
  pruneLocalRows(now);
  if (!localMapCache || localMapCache.revision !== localMapRevision) {
    const map = new Map<string, ModelCapabilities>();
    for (const [id, entry] of localRows) {
      if (entry.materialized !== null) map.set(id, entry.materialized);
    }
    localMapCache = { revision: localMapRevision, map };
  }
  return localMapCache.map;
}

function clearLocalState(options: { preserveInvalidations?: boolean } = {}): void {
  localCacheEpoch += 1;
  localMapRevision += 1;
  localLastStoreTime = 0;
  localRows = new Map();
  localMapCache = null;
  latestModelFetchSequence = new Map();
  legacyCache = null;
  routingTableModelIdsCache.clear();
  if (!options.preserveInvalidations) {
    invalidatedModelIds = new Map();
    lastInvalidatedAt = 0;
  }
}

export function clearModelCapabilitiesCache(): void {
  clearLocalState();
}

function pruneInvalidatedModelIds(at: number): void {
  const cutoff = at - MODEL_CAPABILITIES_INVALIDATION_RETENTION_MS;
  for (const [id, timestamp] of invalidatedModelIds) {
    if (timestamp < cutoff) invalidatedModelIds.delete(id);
  }
}

// Check invalidation retention on read so an id invalidated once does not keep
// skipping legacy/slot reads forever when no later invalidation prunes the map.
function getInvalidatedModelIdTimestamp(id: string, at: number): number | undefined {
  const timestamp = invalidatedModelIds.get(id);
  if (timestamp === undefined) return undefined;
  if (timestamp < at - MODEL_CAPABILITIES_INVALIDATION_RETENTION_MS) {
    invalidatedModelIds.delete(id);
    return undefined;
  }
  return timestamp;
}

function getEffectiveInvalidatedAt(
  id: string,
  at: number,
  remoteInvalidatedAt: number | undefined
): number | undefined {
  const local = getInvalidatedModelIdTimestamp(id, at);
  if (remoteInvalidatedAt === undefined) return local;
  if (remoteInvalidatedAt < at - MODEL_CAPABILITIES_INVALIDATION_RETENTION_MS) return local;
  if (local === undefined) return remoteInvalidatedAt;
  return Math.max(local, remoteInvalidatedAt);
}

// Invalidation timestamps only advance on invalidation, so they stay close to
// wall-clock time while still ordering repeated same-millisecond invalidations.
function nextInvalidatedAt(): number {
  lastInvalidatedAt = Math.max(Date.now(), lastInvalidatedAt + 1);
  return lastInvalidatedAt;
}

function recordInvalidatedModelId(id: string, at: number): void {
  invalidatedModelIds.delete(id);
  while (invalidatedModelIds.size >= MODEL_CAPABILITIES_INVALIDATED_IDS_MAX) {
    const oldest = invalidatedModelIds.keys().next().value;
    if (oldest === undefined) break;
    invalidatedModelIds.delete(oldest);
  }
  invalidatedModelIds.set(id, at);
}

// Explicit invalidation clears local state and deletes the affected v3 slots.
// It also removes the legacy union so a later read cannot repopulate an
// invalidated id from the old blob.
export async function invalidateModelCapabilitiesCache(
  env: ModelCapabilitiesEnv,
  modelIds: ReadonlyArray<string>
): Promise<void> {
  const invalidatedAt = nextInvalidatedAt();
  clearLocalState({ preserveInvalidations: true });
  pruneInvalidatedModelIds(invalidatedAt);
  for (const id of modelIds) recordInvalidatedModelId(id, invalidatedAt);

  // Snapshot writes that started before invalidation so writes scheduled by
  // later requests do not extend this wait. The wait is bounded so a stuck KV
  // put cannot starve the deletes or hang the caller.
  const inFlight = Array.from(pendingKvWrites);
  if (inFlight.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>(resolve => {
      timer = setTimeout(resolve, MODEL_CAPABILITIES_INVALIDATION_WRITE_TIMEOUT_MS);
      void Promise.allSettled(inFlight).then(() => resolve());
    });
    if (timer !== undefined) clearTimeout(timer);
  }

  // Persist the invalidation timestamp before deleting slots so every isolate
  // can reject rows written before this invalidation, including a slow fill
  // from another isolate that recreates a slot after the delete.
  await runWithConcurrency(modelIds, KV_OPERATION_CONCURRENCY, async id => {
    await env.AUTO_ROUTING_CONFIG.put(
      invalidationKeyForModelId(id),
      JSON.stringify({ modelId: id, invalidatedAt } satisfies InvalidationPayload),
      { expirationTtl: MODEL_CAPABILITIES_INVALIDATION_TTL_SECONDS }
    );
  });

  const keys = new Set<string>();
  for (const id of modelIds) keys.add(slotKeyForModelId(id));
  keys.add(MODEL_CAPABILITIES_KV_KEY);

  await runWithConcurrency(Array.from(keys), KV_OPERATION_CONCURRENCY, async key => {
    await env.AUTO_ROUTING_CONFIG.delete(key);
  });
}

function trackKvWrite<T>(promise: Promise<T>): Promise<T> {
  pendingKvWrites.add(promise);
  const remove = () => {
    pendingKvWrites.delete(promise);
  };
  promise.then(remove, remove);
  return promise;
}

async function runWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      await worker(items[current]);
    }
  });
  await Promise.all(workers);
}

async function queryModelCapabilities(
  env: ModelCapabilitiesEnv,
  modelIds: ReadonlyArray<string>
): Promise<Map<string, ModelCapabilitiesCacheRow>> {
  const out = new Map<string, ModelCapabilitiesCacheRow>();
  if (modelIds.length === 0) return out;
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 });
  const rows = await db
    .select({
      openrouterId: modelStats.openrouterId,
      inputModalities: modelStats.inputModalities,
      contextLength: modelStats.contextLength,
      isActive: modelStats.isActive,
    })
    .from(modelStats)
    .where(inArray(modelStats.openrouterId, modelIds as string[]));
  for (const row of rows) {
    if (typeof row.openrouterId !== 'string') continue;
    out.set(
      row.openrouterId,
      normalizeRow({
        inputModalities: Array.isArray(row.inputModalities) ? row.inputModalities : [],
        contextLength: typeof row.contextLength === 'number' ? row.contextLength : null,
        isActive: typeof row.isActive === 'boolean' ? row.isActive : null,
      })
    );
  }
  return out;
}

// A routing table is an immutable snapshot, so its deduplicated candidate ids
// can be reused across requests in this isolate. Bounded and TTL'd so a stream
// of table versions cannot grow the map without limit.
const MODEL_IDS_CACHE_TTL_MS = 60_000;
const MODEL_IDS_CACHE_MAX_SIZE = 8;

type ModelIdsCacheEntry = {
  ids: ReadonlyArray<string>;
  expiresAt: number;
};

const routingTableModelIdsCache = new Map<RoutingTable, ModelIdsCacheEntry>();

function getRoutingTableModelIds(table: RoutingTable): ReadonlyArray<string> {
  const now = Date.now();
  const cached = routingTableModelIdsCache.get(table);
  if (cached && cached.expiresAt > now) {
    return cached.ids;
  }
  if (cached) routingTableModelIdsCache.delete(table);
  const ids = new Set<string>();
  const routes = table.routes;
  for (const routeKey in routes) {
    if (!Object.hasOwn(routes, routeKey)) continue;
    const route = routes[routeKey];
    if (!route) continue;
    for (const candidate of route) {
      ids.add(candidate.model);
    }
  }
  const list = Array.from(ids);
  if (routingTableModelIdsCache.size >= MODEL_IDS_CACHE_MAX_SIZE) {
    const oldest = routingTableModelIdsCache.keys().next().value;
    if (oldest !== undefined) routingTableModelIdsCache.delete(oldest);
  }
  routingTableModelIdsCache.set(table, { ids: list, expiresAt: now + MODEL_IDS_CACHE_TTL_MS });
  return list;
}

// Tombstones are deliberately NOT merged: callers must see a tombstoned id
// exactly as they see an unknown one (`caps === undefined`), which fails
// required modalities closed and leaves context length unproven.
function materializeRow(row: ModelCapabilitiesCacheRow): ModelCapabilities {
  const inputModalities = foldInputModalities(row.inputModalities);
  Object.freeze(inputModalities);
  const capabilities: ModelCapabilities = {
    inputModalities,
    contextLength: row.contextLength,
    isActive: row.isActive ?? null,
  };
  Object.freeze(capabilities);
  return capabilities;
}

function materializeRows(row: ModelCapabilitiesCacheRow): {
  row: ModelCapabilitiesCacheRow;
  materialized: ModelCapabilities | null;
} {
  return {
    row,
    materialized: row.absent === true ? null : materializeRow(row),
  };
}

function parseSlotValue(raw: string, slot: number): SlotPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.modelId !== 'string' ||
      parsed.modelId.length === 0 ||
      !isRecord(parsed.row)
    ) {
      console.warn(
        JSON.stringify({ event: 'kv_model_capabilities_corrupt', key: slotKeyForSlot(slot) })
      );
      return null;
    }
    const row = ModelCapabilitiesCacheRowSchema.safeParse(parsed.row);
    if (!row.success) {
      console.warn(
        JSON.stringify({ event: 'kv_model_capabilities_corrupt', key: slotKeyForSlot(slot) })
      );
      return null;
    }
    return { modelId: parsed.modelId, row: normalizeRow(row.data) };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'kv_model_capabilities_corrupt',
        key: slotKeyForSlot(slot),
        ...formatError(error),
      })
    );
    return null;
  }
}

type KvEntry = { value: string | null; metadata?: unknown };
type KvValue = { value: string | null; metadata: unknown };

async function readKvValues(
  env: ModelCapabilitiesEnv,
  keys: ReadonlyArray<string>
): Promise<Map<string, KvValue>> {
  const out = new Map<string, KvValue>();
  for (let start = 0; start < keys.length; start += KV_BULK_READ_LIMIT) {
    const chunk = keys.slice(start, start + KV_BULK_READ_LIMIT);
    const result: unknown = await env.AUTO_ROUTING_CONFIG.getWithMetadata(chunk);
    if (result instanceof Map) {
      for (const [key, entry] of result as Map<string, KvEntry | undefined>) {
        out.set(key, {
          value: typeof entry?.value === 'string' ? entry.value : null,
          metadata: entry?.metadata ?? null,
        });
      }
    } else {
      // Some test doubles only model the single-key overload.
      for (const key of chunk) {
        const single = await env.AUTO_ROUTING_CONFIG.getWithMetadata(key);
        out.set(key, {
          value: typeof single?.value === 'string' ? single.value : null,
          metadata: single?.metadata ?? null,
        });
      }
    }
  }
  return out;
}

function writtenAtFromMetadata(metadata: unknown): number {
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    typeof (metadata as { writtenAt?: unknown }).writtenAt === 'number'
  ) {
    return (metadata as { writtenAt: number }).writtenAt;
  }
  return Date.now();
}

function slotWrittenAtFromMetadata(metadata: unknown): number | null {
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    typeof (metadata as { writtenAt?: unknown }).writtenAt === 'number'
  ) {
    return (metadata as { writtenAt: number }).writtenAt;
  }
  return null;
}

function parseInvalidationValue(raw: string, modelId: string): number | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.modelId !== modelId ||
      typeof parsed.invalidatedAt !== 'number' ||
      !Number.isFinite(parsed.invalidatedAt)
    ) {
      console.warn(
        JSON.stringify({
          event: 'kv_model_capabilities_corrupt',
          key: invalidationKeyForModelId(modelId),
        })
      );
      return null;
    }
    return parsed.invalidatedAt;
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'kv_model_capabilities_corrupt',
        key: invalidationKeyForModelId(modelId),
        ...formatError(error),
      })
    );
    return null;
  }
}

async function loadLegacyCacheEntry(
  env: ModelCapabilitiesEnv,
  now: number
): Promise<LegacyCacheEntry> {
  const expiresAt = now + MODEL_CAPABILITIES_IN_MEMORY_TTL_MS;
  const result = await env.AUTO_ROUTING_CONFIG.getWithMetadata(MODEL_CAPABILITIES_KV_KEY);
  const raw = result?.value ?? null;
  if (raw === null) {
    return { expiresAt, writtenAt: now, parsed: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'kv_model_capabilities_corrupt', ...formatError(error) }));
    return { expiresAt, writtenAt: now, parsed: null };
  }
  if (!isRecord(parsed)) {
    console.warn(JSON.stringify({ event: 'kv_model_capabilities_corrupt' }));
    return { expiresAt, writtenAt: now, parsed: null };
  }
  return { expiresAt, writtenAt: writtenAtFromMetadata(result?.metadata), parsed };
}

async function readLegacyCapabilities(
  env: ModelCapabilitiesEnv,
  modelIds: ReadonlyArray<string>,
  epoch: number
): Promise<{
  rows: Map<string, ModelCapabilitiesCacheRow>;
  writtenAt: number;
} | null> {
  const now = Date.now();
  let cached = legacyCache;
  if (!cached || cached.expiresAt <= now) {
    const loaded = await loadLegacyCacheEntry(env, now);
    if (epoch === localCacheEpoch) legacyCache = loaded;
    cached = loaded;
  }
  if (cached.parsed === null) return null;
  const parsed = cached.parsed;
  const rows = new Map<string, ModelCapabilitiesCacheRow>();
  for (const id of modelIds) {
    if (getInvalidatedModelIdTimestamp(id, Date.now()) !== undefined) continue;
    if (!Object.hasOwn(parsed, id)) continue;
    const row = ModelCapabilitiesCacheRowSchema.safeParse(parsed[id]);
    if (!row.success) {
      console.warn(JSON.stringify({ event: 'kv_model_capabilities_corrupt', modelId: id }));
      continue;
    }
    rows.set(id, normalizeRow(row.data));
  }
  return { rows, writtenAt: cached.writtenAt };
}

type SlotWrite = {
  modelId: string;
  row: ModelCapabilitiesCacheRow;
  materialized: ModelCapabilities | null;
  ttlSeconds: number;
  writtenAt: number;
  cacheLocally: boolean;
};

async function publishSlotWrites(
  env: ModelCapabilitiesEnv,
  writes: ReadonlyArray<SlotWrite>,
  epoch: number,
  fetchSequence: number
): Promise<void> {
  if (writes.length === 0 || epoch !== localCacheEpoch) return;
  await runWithConcurrency(writes, KV_OPERATION_CONCURRENCY, async write => {
    if (epoch !== localCacheEpoch) return;
    if (hasNewerTrackedFetch(write.modelId, fetchSequence)) return;
    try {
      await env.AUTO_ROUTING_CONFIG.put(
        slotKeyForModelId(write.modelId),
        JSON.stringify({ modelId: write.modelId, row: write.row } satisfies SlotPayload),
        {
          expirationTtl: write.ttlSeconds,
          metadata: { writtenAt: write.writtenAt },
        }
      );
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'auto_routing_capabilities_write_back_failed',
          ...formatError(error),
        })
      );
      return;
    }
    if (epoch !== localCacheEpoch) return;
    if (write.cacheLocally) {
      storeLocalRow(write.modelId, write.row, write.materialized, Date.now(), fetchSequence);
    }
  });
}

function scheduleSlotWrites(
  env: ModelCapabilitiesEnv,
  writes: ReadonlyArray<SlotWrite>,
  epoch: number,
  fetchSequence: number,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<void> | undefined {
  if (writes.length === 0 || epoch !== localCacheEpoch) return undefined;
  const tracked = trackKvWrite(publishSlotWrites(env, writes, epoch, fetchSequence));
  if (waitUntil) {
    waitUntil(tracked);
  }
  return tracked;
}

// The lookup covers published routing-table models and custom pool entries.
// Lookup errors and budget timeouts are logged and propagated so callers can
// distinguish an outage from a successful lookup that found no capability rows.
export async function getModelCapabilities(
  env: ModelCapabilitiesEnv,
  options: {
    router?: AutoRouter;
    additionalModelIds?: ReadonlyArray<string>;
    waitUntil?: (promise: Promise<unknown>) => void;
    routingTable?: RoutingTable | null | Promise<RoutingTable | null>;
  } = {}
): Promise<ModelCapabilitiesMap> {
  const router = options.router ?? DEFAULT_AUTO_ROUTER;
  const load = async (): Promise<ModelCapabilitiesMap> => {
    // The routing table is read at most once per request. Callers that already
    // started the fetch (decide.ts) pass it in so the capability lookup shares
    // the same KV read, JSON parse, and Zod validation. Keeping the await
    // inside this closure means the 500ms sub-budget still covers it.
    const { waitUntil } = options;
    const ctx = waitUntil ? { waitUntil } : undefined;
    const routingTable =
      options.routingTable !== undefined
        ? await options.routingTable
        : await getRoutingTable(env, router, ctx);
    const additionalIds = options.additionalModelIds ?? [];
    if (!routingTable && additionalIds.length === 0) {
      return new Map();
    }

    const requestEpoch = localCacheEpoch;
    const fetchStartedAt = Date.now();
    localFetchSequence += 1;
    const fetchSequence = localFetchSequence;
    const requestedIds = new Set<string>();
    if (routingTable) {
      for (const id of getRoutingTableModelIds(routingTable)) requestedIds.add(id);
    }
    for (const id of additionalIds) requestedIds.add(id);

    const resolved = new Map<
      string,
      { row: ModelCapabilitiesCacheRow; materialized: ModelCapabilities | null }
    >();
    let pendingIds = Array.from(requestedIds).filter(id => !hasFreshLocalRow(id, Date.now()));
    for (const id of pendingIds) {
      trackModelFetchSequence(id, fetchSequence);
    }

    const remoteInvalidations = new Map<string, number>();

    // 1. Read only the slots needed by the requested ids, plus their persisted
    // invalidation timestamps so an invalidation from another isolate is
    // honored without a separate KV round trip.
    if (pendingIds.length > 0) {
      const slots = new Map<number, string>();
      for (const id of pendingIds) {
        const slot = modelCapabilitySlot(id);
        if (!slots.has(slot)) slots.set(slot, slotKeyForSlot(slot));
      }
      const readKeys = new Set<string>(slots.values());
      for (const id of pendingIds) readKeys.add(invalidationKeyForModelId(id));
      const values = await readKvValues(env, Array.from(readKeys));
      const now = Date.now();
      for (const id of pendingIds) {
        const kvValue = values.get(invalidationKeyForModelId(id));
        const raw = kvValue?.value ?? null;
        if (raw === null) continue;
        const invalidatedAt = parseInvalidationValue(raw, id);
        if (
          invalidatedAt !== null &&
          invalidatedAt >= now - MODEL_CAPABILITIES_INVALIDATION_RETENTION_MS
        ) {
          remoteInvalidations.set(id, invalidatedAt);
        }
      }
      const parsedSlots = new Map<
        number,
        { payload: SlotPayload | null; writtenAt: number | null }
      >();
      for (const slot of slots.keys()) {
        const kvValue = values.get(slotKeyForSlot(slot));
        const raw = kvValue?.value ?? null;
        parsedSlots.set(slot, {
          payload: raw === null ? null : parseSlotValue(raw, slot),
          writtenAt: slotWrittenAtFromMetadata(kvValue?.metadata),
        });
      }
      for (const id of pendingIds) {
        const slotEntry = parsedSlots.get(modelCapabilitySlot(id));
        const payload = slotEntry?.payload;
        if (!slotEntry || !payload || payload.modelId !== id) continue;
        const invalidatedAt = getEffectiveInvalidatedAt(id, now, remoteInvalidations.get(id));
        if (
          invalidatedAt !== undefined &&
          (slotEntry.writtenAt === null || slotEntry.writtenAt <= invalidatedAt)
        ) {
          continue;
        }
        const entry = materializeRows(payload.row);
        resolved.set(id, entry);
        if (requestEpoch === localCacheEpoch) {
          storeLocalRow(id, entry.row, entry.materialized, now, fetchSequence);
        }
      }
      pendingIds = pendingIds.filter(id => !resolved.has(id) && !hasFreshLocalRow(id, Date.now()));
    }

    // 2. Fill missing slots from the read-only legacy union. Only the
    // requested ids are validated. Migrated rows keep the legacy key's
    // original expiry instead of getting a fresh hour.
    if (pendingIds.length > 0) {
      const legacyNow = Date.now();
      const legacyTargets = pendingIds.filter(
        id => getEffectiveInvalidatedAt(id, legacyNow, remoteInvalidations.get(id)) === undefined
      );
      if (legacyTargets.length > 0) {
        const legacy = await readLegacyCapabilities(env, legacyTargets, requestEpoch);
        if (legacy) {
          const now = Date.now();
          const remainingSeconds = Math.floor(
            (legacy.writtenAt + MODEL_CAPABILITIES_KV_TTL_SECONDS * 1_000 - now) / 1_000
          );
          const migrationWrites: SlotWrite[] = [];
          for (const [id, row] of legacy.rows) {
            const entry = materializeRows(row);
            resolved.set(id, entry);
            if (requestEpoch === localCacheEpoch) {
              storeLocalRow(id, entry.row, entry.materialized, now, fetchSequence);
            }
            if (remainingSeconds >= KV_MINIMUM_TTL_SECONDS) {
              migrationWrites.push({
                modelId: id,
                row: entry.row,
                materialized: entry.materialized,
                ttlSeconds: remainingSeconds,
                writtenAt: legacy.writtenAt,
                cacheLocally: false,
              });
            }
          }
          const migrationDone = scheduleSlotWrites(
            env,
            migrationWrites,
            requestEpoch,
            fetchSequence,
            waitUntil
          );
          if (migrationDone && !waitUntil) await migrationDone;
        }
        pendingIds = pendingIds.filter(
          id => !resolved.has(id) && !hasFreshLocalRow(id, Date.now())
        );
      }
    }

    // 3. Query Postgres once for everything still unresolved, recording
    // tombstones for ids with no model_stats row.
    if (pendingIds.length > 0) {
      const fromDb = await queryModelCapabilities(env, pendingIds);
      const now = Date.now();
      const writeSpecs: SlotWrite[] = [];
      for (const id of pendingIds) {
        const row = fromDb.get(id) ?? TOMBSTONE;
        const entry = materializeRows(row);
        resolved.set(id, entry);
        if (routingTable) {
          const invalidatedAt = getEffectiveInvalidatedAt(id, now, remoteInvalidations.get(id));
          // Base `writtenAt` on when the fetch started, not when Postgres
          // answered: a fill that began before an invalidation must stay
          // ordered before it so every isolate rejects the stale row. A fill
          // that began after (or in the same millisecond as) the invalidation
          // sorts strictly after it so its fresh row is accepted.
          writeSpecs.push({
            modelId: id,
            row: entry.row,
            materialized: entry.materialized,
            ttlSeconds: MODEL_CAPABILITIES_KV_TTL_SECONDS,
            writtenAt:
              invalidatedAt !== undefined && fetchStartedAt >= invalidatedAt
                ? Math.max(fetchStartedAt, invalidatedAt + 1)
                : fetchStartedAt,
            cacheLocally: true,
          });
        }
      }
      const writeDone = scheduleSlotWrites(env, writeSpecs, requestEpoch, fetchSequence, waitUntil);
      if (writeDone && !waitUntil) await writeDone;
    }

    const base = getLocalMap(Date.now());
    let result: Map<string, ModelCapabilities> = base;
    for (const [id, entry] of resolved) {
      if (entry.materialized === null) {
        if (result.has(id)) {
          if (result === base) result = new Map(base);
          result.delete(id);
        }
        continue;
      }
      if (result.get(id) === entry.materialized) continue;
      if (result === base) result = new Map(base);
      result.set(id, entry.materialized);
    }
    return result;
  };

  try {
    return await raceWithBudget(load(), MODEL_CAPABILITIES_LOOKUP_BUDGET_MS);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'auto_routing_capabilities_lookup_failed',
        ...formatError(error),
      })
    );
    throw error;
  }
}

// Race a promise against a millisecond budget without leaking the slow
// promise. The eventual rejection of the loser is intentionally swallowed
// so it never surfaces as an unhandled rejection after the budget has
// already fired.
function raceWithBudget<T>(promise: Promise<T>, budgetMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('capability lookup budget exceeded')), budgetMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    // Attach a no-op catch so the losing promise does not surface as an
    // unhandled rejection after the budget has already fired.
    promise.catch(() => {});
  });
}
