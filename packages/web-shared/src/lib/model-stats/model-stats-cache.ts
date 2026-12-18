import 'server-only';

import { ENKRYPT_PUBLICATION_ENABLED } from '@kilocode/web-shared/lib/config.server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { enkrypt_sync_state, modelStats, type ModelStats } from '@kilocode/db/schema';
import { desc, eq, sql } from 'drizzle-orm';
import { requireCustomLlmsById } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const CACHE_TTL_MS = 5 * 60 * 1000;
export const MODEL_STATS_CACHE_TTL_MS = CACHE_TTL_MS;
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

type CacheState = {
  cached: ModelStatsSnapshot | null;
  inFlight: Promise<ModelStatsSnapshot> | null;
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
const cacheByClient = new Map<ModelStatsLoadClient, CacheState>();
const invalidationListeners = new Set<() => void>();
let generation = 0;

/** Registers cleanup for derived caches that key off snapshot objects. */
export function subscribeModelStatsCacheInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

function cacheFor(fromDb: ModelStatsLoadClient): CacheState {
  const existing = cacheByClient.get(fromDb);
  if (existing) return existing;
  const state: CacheState = { cached: null, inFlight: null, failure: null };
  cacheByClient.set(fromDb, state);
  return state;
}

export function isModelStatsSnapshotFresh(
  snapshot: ModelStatsCacheMetadata,
  now = Date.now()
): boolean {
  const age = now - snapshot.observedAt;
  return snapshot.generation === generation && age >= 0 && age < CACHE_TTL_MS;
}

async function loadEntries(fromDb: ModelStatsLoadClient): Promise<ModelStatsCacheEntry[]> {
  if (!ENKRYPT_PUBLICATION_ENABLED) {
    const rows = await fromDb
      .select({ stat: modelStats })
      .from(modelStats)
      .orderBy(desc(modelStats.codingIndex));
    return rows.map(row => ({ ...row, verification: undefined }));
  }
  return fromDb
    .select({
      stat: modelStats,
      verification: sql<unknown>`${enkrypt_sync_state.verified_models} -> ${modelStats.openrouterId}`,
    })
    .from(modelStats)
    .leftJoin(enkrypt_sync_state, eq(enkrypt_sync_state.job_name, 'enkrypt'))
    .orderBy(desc(modelStats.codingIndex));
}

/** The client a snapshot load uses: the caller's, or the primary when it passes none. */
export function modelStatsLoadClient(fromDb?: ModelStatsLoadClient): ModelStatsLoadClient {
  return fromDb ?? db;
}

/**
 * Reports every failed load once per client, warm or cold, so an outage stays observable. The
 * message names what the cache did with that failure, because a cold failure serves nothing.
 */
function reportLoadFailure(state: CacheState, error: unknown): void {
  if (state.reportedError === error) return;
  state.reportedError = error;
  const reason = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, ' ')
    .trim();
  const served = state.cached ? 'serving the last known-good snapshot' : 'serving no model stats';
  warnExceptInTest(`[model-stats] snapshot unavailable: ${reason}; ${served}`);
}

export async function getModelStatsSnapshot({
  fromDb,
}: { fromDb?: ModelStatsLoadClient } = {}): Promise<ModelStatsSnapshot> {
  const client = modelStatsLoadClient(fromDb);
  const state = cacheFor(client);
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
      const snapshot = {
        entries,
        observedAt,
        generation: startGeneration,
        customLlmIds: new Set(customLlmsById.keys()),
      };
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

export function invalidateModelStatsCache(): void {
  generation++;
  for (const state of cacheByClient.values()) {
    state.inFlight = null;
    state.failure = null;
  }
  for (const listener of invalidationListeners) listener();
}
