import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  enkrypt_sync_state,
  modelStats,
  type ModelStats,
  type ModelStatsBenchmarks,
} from '@kilocode/db/schema';
import { desc, eq, sql } from 'drizzle-orm';
import { requireCustomLlmsById } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

export const MODEL_STATS_CACHE_TTL_MS = 5 * 60 * 1000;
const FAILURE_RETRY_MS = 15 * 1000;

/** The read client a caller loads the snapshot with; `db` is the Frankfurt primary. */
export type ModelStatsLoadClient = typeof db;

export type ModelStatsCacheEntry = Readonly<{ stat: ModelStats; verification: unknown }>;
export type ModelStatsCacheMetadata = Readonly<{
  observedAt: number;
  generation: number;
  /** Lowercased ids of custom LLMs, whose stats must never be published. */
  customLlmIds: ReadonlySet<string>;
}>;
export type ModelStatsSnapshot = ModelStatsCacheMetadata & {
  readonly entries: readonly ModelStatsCacheEntry[];
};

/** The narrow benchmark slices published to hot catalog consumers. */
export type ModelStatsCatalogBenchmarks = Readonly<{
  enkrypt?: NonNullable<ModelStatsBenchmarks>['enkrypt'];
  kiloBench?: { evals?: Record<string, unknown> };
}>;
export type ModelStatsCatalogEntry = Readonly<{
  stat: Readonly<{
    openrouterId: ModelStats['openrouterId'];
    isActive: ModelStats['isActive'];
    isStealth: ModelStats['isStealth'];
    benchmarks: ModelStatsCatalogBenchmarks | null;
  }>;
  verification: unknown;
}>;
export type ModelStatsCatalogSnapshot = ModelStatsCacheMetadata & {
  readonly entries: readonly ModelStatsCatalogEntry[];
};

type CacheState<TSnapshot> = {
  cached: TSnapshot | null;
  inFlight: Promise<TSnapshot> | null;
  failure: { retryAt: number; error: unknown } | null;
  /** The error this client last reported, so one outage logs one line per client. */
  reportedError?: unknown;
};

/**
 * One snapshot per read client. The web app invalidates this cache right after a
 * model-stats write and must load the primary, while the AI gateway handlers run in
 * `sfo1` and must load the replica. A shared snapshot would serve replica rows to a
 * web request that just invalidated, or primary rows to a gateway request. A process
 * serves one app, so this holds one entry there.
 */
const cacheByClient = new Map<ModelStatsLoadClient, CacheState<ModelStatsSnapshot>>();
const catalogCacheByClient = new Map<ModelStatsLoadClient, CacheState<ModelStatsCatalogSnapshot>>();
let generation = 0;

type ModelStatsCacheInvalidationListener = () => void;
const cacheInvalidationListeners = new Set<ModelStatsCacheInvalidationListener>();

/** Registers a callback that clears derived caches whenever model stats are invalidated. */
export function onModelStatsCacheInvalidate(
  listener: ModelStatsCacheInvalidationListener
): () => void {
  cacheInvalidationListeners.add(listener);
  return () => {
    cacheInvalidationListeners.delete(listener);
  };
}

function cacheFor<TSnapshot>(
  cacheByClient: Map<ModelStatsLoadClient, CacheState<TSnapshot>>,
  fromDb: ModelStatsLoadClient
): CacheState<TSnapshot> {
  const existing = cacheByClient.get(fromDb);
  if (existing) return existing;
  const state: CacheState<TSnapshot> = { cached: null, inFlight: null, failure: null };
  cacheByClient.set(fromDb, state);
  return state;
}

export function isModelStatsSnapshotFresh(snapshot: ModelStatsCacheMetadata): boolean {
  const age = Date.now() - snapshot.observedAt;
  return snapshot.generation === generation && age >= 0 && age < MODEL_STATS_CACHE_TTL_MS;
}

async function loadEntries(fromDb: ModelStatsLoadClient): Promise<ModelStatsCacheEntry[]> {
  return fromDb
    .select({
      stat: modelStats,
      verification: sql<unknown>`${enkrypt_sync_state.verified_models} -> ${modelStats.openrouterId}`,
    })
    .from(modelStats)
    .leftJoin(enkrypt_sync_state, eq(enkrypt_sync_state.job_name, 'enkrypt'))
    .orderBy(desc(modelStats.codingIndex));
}

async function loadCatalogEntries(fromDb: ModelStatsLoadClient): Promise<ModelStatsCatalogEntry[]> {
  const rows = await fromDb
    .select({
      openrouterId: modelStats.openrouterId,
      isActive: modelStats.isActive,
      isStealth: modelStats.isStealth,
      enkrypt: sql<unknown>`${modelStats.benchmarks} -> 'enkrypt'`,
      terminalBench: sql<unknown>`${modelStats.benchmarks} #> '{kiloBench,evals,terminal-bench}'`,
      verification: sql<unknown>`${enkrypt_sync_state.verified_models} -> ${modelStats.openrouterId}`,
    })
    .from(modelStats)
    .leftJoin(enkrypt_sync_state, eq(enkrypt_sync_state.job_name, 'enkrypt'))
    .orderBy(desc(modelStats.codingIndex));

  return rows.map(row => {
    const benchmarks: ModelStatsCatalogBenchmarks = {
      ...(row.enkrypt === null || row.enkrypt === undefined
        ? {}
        : { enkrypt: row.enkrypt as ModelStatsCatalogBenchmarks['enkrypt'] }),
      ...(row.terminalBench === null || row.terminalBench === undefined
        ? {}
        : { kiloBench: { evals: { 'terminal-bench': row.terminalBench } } }),
    };
    return {
      stat: {
        openrouterId: row.openrouterId,
        isActive: row.isActive,
        isStealth: row.isStealth,
        benchmarks,
      },
      verification: row.verification,
    };
  });
}

/** The client a snapshot load uses: the caller's, or the primary when it passes none. */
export function modelStatsLoadClient(fromDb?: ModelStatsLoadClient): ModelStatsLoadClient {
  return fromDb ?? db;
}

/**
 * Reports every failed load once per client, warm or cold, so an outage stays observable. The
 * message names what the cache did with that failure, because a cold failure serves nothing.
 */
function reportLoadFailure<TSnapshot>(state: CacheState<TSnapshot>, error: unknown): void {
  if (state.reportedError === error) return;
  state.reportedError = error;
  const reason = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, ' ')
    .trim();
  const served = state.cached ? 'serving the last known-good snapshot' : 'serving no model stats';
  warnExceptInTest(`[model-stats] snapshot unavailable: ${reason}; ${served}`);
}

async function loadCachedSnapshot<
  TEntry,
  TSnapshot extends ModelStatsCacheMetadata & { readonly entries: readonly TEntry[] },
>({
  fromDb,
  cacheByClient,
  loadEntries,
  createSnapshot,
}: {
  fromDb?: ModelStatsLoadClient;
  cacheByClient: Map<ModelStatsLoadClient, CacheState<TSnapshot>>;
  loadEntries: (client: ModelStatsLoadClient) => Promise<TEntry[]>;
  createSnapshot: (
    entries: TEntry[],
    customLlmIds: ReadonlySet<string>,
    metadata: { observedAt: number; generation: number }
  ) => TSnapshot;
}): Promise<TSnapshot> {
  const client = modelStatsLoadClient(fromDb);
  const state = cacheFor(cacheByClient, client);
  if (state.cached && isModelStatsSnapshotFresh(state.cached)) return state.cached;
  if (state.inFlight) return state.inFlight;
  if (state.failure && Date.now() < state.failure.retryAt) {
    if (state.cached) return state.cached;
    throw state.failure.error;
  }
  const startGeneration = generation;
  const observedAt = Date.now();
  const thisLoad = (async () => {
    try {
      const [entries, customLlmsById] = await Promise.all([
        loadEntries(client),
        requireCustomLlmsById(),
      ]);
      const snapshot = createSnapshot(entries, new Set(customLlmsById.keys()), {
        observedAt,
        generation: startGeneration,
      });
      if (generation === startGeneration) {
        state.cached = snapshot;
        state.failure = null;
        state.reportedError = undefined;
      }
      return snapshot;
    } catch (error) {
      if (generation === startGeneration) {
        state.failure = { retryAt: Date.now() + FAILURE_RETRY_MS, error };
        // Report here, not only in the derived views: this catch serves the last known-good
        // snapshot when it has one, so a warm failure never reaches a caller as a rejection.
        reportLoadFailure(state, error);
      }
      if (state.cached) return state.cached;
      throw error;
    }
  })().finally(() => {
    if (state.inFlight === thisLoad) state.inFlight = null;
  });
  state.inFlight = thisLoad;
  return thisLoad;
}

export function getModelStatsSnapshot({
  fromDb,
}: { fromDb?: ModelStatsLoadClient } = {}): Promise<ModelStatsSnapshot> {
  return loadCachedSnapshot({
    fromDb,
    cacheByClient,
    loadEntries,
    createSnapshot: (entries, customLlmIds, metadata) => ({
      entries,
      observedAt: metadata.observedAt,
      generation: metadata.generation,
      customLlmIds,
    }),
  });
}

export function getCatalogModelStatsSnapshot({
  fromDb,
}: { fromDb?: ModelStatsLoadClient } = {}): Promise<ModelStatsCatalogSnapshot> {
  return loadCachedSnapshot({
    fromDb,
    cacheByClient: catalogCacheByClient,
    loadEntries: loadCatalogEntries,
    createSnapshot: (entries, customLlmIds, metadata) => ({
      entries,
      observedAt: metadata.observedAt,
      generation: metadata.generation,
      customLlmIds,
    }),
  });
}

export function invalidateModelStatsCache(): void {
  generation++;
  for (const cache of [cacheByClient, catalogCacheByClient]) {
    for (const state of cache.values()) {
      state.inFlight = null;
      state.failure = null;
    }
  }
  for (const listener of cacheInvalidationListeners) listener();
}

export function resetModelStatsCacheForTests(): void {
  generation++;
  cacheByClient.clear();
  catalogCacheByClient.clear();
  for (const listener of cacheInvalidationListeners) listener();
}
