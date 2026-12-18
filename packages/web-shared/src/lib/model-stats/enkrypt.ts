import { ENKRYPT_PUBLICATION_ENABLED } from '@kilocode/web-shared/lib/config.server';
import { KILO_AUTO_MODEL_PREFIX } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { isEnkryptPublicModel } from './enkrypt-publication';
import {
  getModelStatsSnapshot,
  isModelStatsSnapshotFresh,
  type ModelStatsCacheEntry,
  type ModelStatsLoadClient,
  type ModelStatsSnapshot,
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

export type EnkryptBenchmarks = ModelStatsSnapshot | null;

type PreparedEnkryptEntry = Readonly<{
  benchmark: ReturnType<typeof EnkryptBenchmarkSchema.parse>;
  ingestedAtMs: number;
  checkedAtMs: number | undefined;
}>;

type IndexedSnapshotEntry = PreparedEnkryptEntry | null;

const INDEXED_SNAPSHOTS = new WeakMap<
  ModelStatsSnapshot,
  ReadonlyMap<string, IndexedSnapshotEntry>
>();

/**
 * Parses the stored benchmark and verification once per snapshot entry. The
 * time-dependent checks (`ingestedAt <= now`, `checkedAt <= now`, and
 * freshness) still run at serialization time, so kill switches and cache
 * invalidation stay observable immediately.
 */
function prepareEntry(entry: ModelStatsCacheEntry): PreparedEnkryptEntry | null {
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

function indexSnapshot(snapshot: ModelStatsSnapshot): ReadonlyMap<string, IndexedSnapshotEntry> {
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
  if (
    !ENKRYPT_PUBLICATION_ENABLED ||
    !snapshot ||
    !isModelStatsSnapshotFresh(snapshot) ||
    id.startsWith(KILO_AUTO_MODEL_PREFIX)
  ) {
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

export async function getEnkryptBenchmarks(
  options: { fromDb?: ModelStatsLoadClient } = {}
): Promise<EnkryptBenchmarks> {
  if (!ENKRYPT_PUBLICATION_ENABLED) return null;
  return getModelStatsSnapshot(options).catch(() => null);
}
