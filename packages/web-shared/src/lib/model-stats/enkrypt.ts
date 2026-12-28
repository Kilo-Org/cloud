import { KILO_AUTO_MODEL_PREFIX } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { isEnkryptPublicModel } from './enkrypt-publication';
import {
  getCatalogModelStatsSnapshot,
  isModelStatsSnapshotFresh,
  type ModelStatsCatalogEntry,
  type ModelStatsCatalogSnapshot,
  type ModelStatsLoadClient,
} from './model-stats-cache';
import {
  ENKRYPT_STALE_AFTER_MS,
  EnkryptBenchmarkSchema,
  EnkryptVerificationSchema,
  type EnkryptPublishedBenchmark,
} from '@kilocode/db/schema-types';
import { fingerprintEnkryptScore } from './enkrypt-fingerprint';
import { lookupModelWithKiloGatewayFallback } from './model-id-lookup';

export { ENKRYPT_STALE_AFTER_MS };

export type EnkryptBenchmarks = ModelStatsCatalogSnapshot | null;

type PreparedEnkryptEntry = Readonly<{
  benchmark: ReturnType<typeof EnkryptBenchmarkSchema.parse>;
  ingestedAtMs: number;
  checkedAtMs: number | undefined;
}>;

type IndexedSnapshotEntry = PreparedEnkryptEntry | null;

const INDEXED_SNAPSHOTS = new WeakMap<
  ModelStatsCatalogSnapshot,
  ReadonlyMap<string, IndexedSnapshotEntry>
>();

const SNAPSHOT_REVISION_BOUNDARIES = new WeakMap<ModelStatsCatalogSnapshot, readonly number[]>();

/**
 * Parses the stored benchmark and verification once per snapshot entry. The
 * time-dependent checks (`ingestedAt <= now`, `checkedAt <= now`, and
 * freshness) still run at serialization time, so kill switches and cache
 * invalidation stay observable immediately.
 */
function prepareEntry(entry: ModelStatsCatalogEntry): PreparedEnkryptEntry | null {
  const parsed = EnkryptBenchmarkSchema.safeParse(entry.stat.benchmarks?.enkrypt);
  if (!parsed.success) return null;
  const ingestedAtMs = Date.parse(parsed.data.ingestedAt);
  if (!Number.isFinite(ingestedAtMs)) return null;

  let checkedAtMs: number | undefined;
  const verified = EnkryptVerificationSchema.safeParse(entry.verification);
  if (verified.success) {
    const checkedAt = Date.parse(verified.data.checkedAt);
    if (
      checkedAt >= ingestedAtMs &&
      verified.data.scoreHash === fingerprintEnkryptScore(parsed.data)
    ) {
      checkedAtMs = checkedAt;
    }
  }
  return { benchmark: parsed.data, ingestedAtMs, checkedAtMs };
}

function indexSnapshot(
  snapshot: ModelStatsCatalogSnapshot
): ReadonlyMap<string, IndexedSnapshotEntry> {
  const cached = INDEXED_SNAPSHOTS.get(snapshot);
  if (cached) return cached;

  const byOpenRouterId = new Map<string, IndexedSnapshotEntry>();
  for (const entry of snapshot.entries) {
    const id = entry.stat.openrouterId;
    // Keep the first matching row per id, matching the previous linear scan.
    if (byOpenRouterId.has(id)) continue;
    if (!isEnkryptPublicModel(entry.stat, snapshot.customLlmIds)) {
      byOpenRouterId.set(id, null);
      continue;
    }
    byOpenRouterId.set(id, prepareEntry(entry));
  }
  INDEXED_SNAPSHOTS.set(snapshot, byOpenRouterId);
  return byOpenRouterId;
}

function publishPreparedEntry(
  prepared: PreparedEnkryptEntry,
  now: number
): EnkryptPublishedBenchmark | undefined {
  if (!Number.isFinite(now) || prepared.ingestedAtMs > now) return undefined;
  let lastCheckedAt = prepared.ingestedAtMs;
  if (prepared.checkedAtMs !== undefined && prepared.checkedAtMs <= now) {
    lastCheckedAt = prepared.checkedAtMs;
  }
  const staleAfter = lastCheckedAt + ENKRYPT_STALE_AFTER_MS;
  return {
    ...prepared.benchmark,
    lastCheckedAt: new Date(lastCheckedAt).toISOString(),
    staleAfter: new Date(staleAfter).toISOString(),
    freshness: now < staleAfter ? 'fresh' : 'stale',
  };
}

export function enkryptFor(
  snapshot: EnkryptBenchmarks,
  id: string
): EnkryptPublishedBenchmark | undefined {
  if (!snapshot || !isModelStatsSnapshotFresh(snapshot) || id.startsWith(KILO_AUTO_MODEL_PREFIX)) {
    return undefined;
  }
  const indexed = indexSnapshot(snapshot);
  const entry = lookupModelWithKiloGatewayFallback(id, candidate => {
    if (!indexed.has(candidate)) return undefined;
    return indexed.get(candidate) ?? false;
  });
  if (!entry) return undefined;
  return publishPreparedEntry(entry, Date.now());
}

export function publishEnkryptModels<T extends { id: string; enkrypt?: unknown }>(
  models: readonly T[],
  snapshot: EnkryptBenchmarks
): (Omit<T, 'enkrypt'> & { enkrypt?: EnkryptPublishedBenchmark })[] {
  return models.map(source => {
    const model = { ...source };
    delete model.enkrypt;
    const enkrypt = enkryptFor(snapshot, model.id);
    return { ...model, ...(enkrypt && { enkrypt }) };
  });
}

function snapshotRevisionBoundaries(snapshot: ModelStatsCatalogSnapshot): readonly number[] {
  const cached = SNAPSHOT_REVISION_BOUNDARIES.get(snapshot);
  if (cached) return cached;

  const times = new Set<number>();
  for (const entry of indexSnapshot(snapshot).values()) {
    if (entry === null) continue;
    times.add(entry.ingestedAtMs);
    times.add(entry.ingestedAtMs + ENKRYPT_STALE_AFTER_MS);
    if (entry.checkedAtMs !== undefined) {
      times.add(entry.checkedAtMs);
      times.add(entry.checkedAtMs + ENKRYPT_STALE_AFTER_MS);
    }
  }
  const boundaries = [...times].sort((a, b) => a - b);
  SNAPSHOT_REVISION_BOUNDARIES.set(snapshot, boundaries);
  return boundaries;
}

/**
 * Revision token for the time-dependent parts of a snapshot's publication.
 * A snapshot can publish different Enkrypt blocks as its entries cross their
 * ingestion, verification, and staleness boundaries, or as the snapshot itself
 * expires or is invalidated. Callers caching a serialized catalog keyed on
 * snapshot identity include this token so a cached body never outlives a
 * state transition.
 */
export function enkryptSnapshotRevision(snapshot: EnkryptBenchmarks): string {
  if (!snapshot) return 'none';
  const now = Date.now();
  if (!isModelStatsSnapshotFresh(snapshot)) {
    return now < snapshot.observedAt ? `pending:${snapshot.observedAt}` : 'inactive';
  }
  const boundaries = snapshotRevisionBoundaries(snapshot);
  let low = 0;
  let high = boundaries.length;
  let boundary: number | undefined;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const candidate = boundaries[mid];
    if (candidate !== undefined && candidate <= now) {
      boundary = candidate;
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return boundary === undefined ? 'active:start' : `active:${boundary}`;
}

export async function getEnkryptBenchmarks(
  options: { fromDb?: ModelStatsLoadClient } = {}
): Promise<EnkryptBenchmarks> {
  return getCatalogModelStatsSnapshot(options).catch(() => null);
}
