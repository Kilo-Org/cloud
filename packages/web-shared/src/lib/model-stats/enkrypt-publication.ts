import { ENKRYPT_PUBLICATION_ENABLED } from '@kilocode/web-shared/lib/config.server';
import type { ModelStats } from '@kilocode/db/schema';
import {
  ENKRYPT_STALE_AFTER_MS,
  EnkryptBenchmarkSchema,
  EnkryptVerificationSchema,
  type EnkryptBenchmark,
  type EnkryptPublishedBenchmark,
} from '@kilocode/db/schema-types';
import { fingerprintEnkryptScore } from './enkrypt-fingerprint';
import {
  isModelStatsSnapshotFresh,
  MODEL_STATS_CACHE_TTL_MS,
  subscribeModelStatsCacheInvalidation,
  type ModelStatsCacheEntry,
  type ModelStatsCacheMetadata,
  type ModelStatsSnapshot,
} from './model-stats-cache';

type PreparedEnkryptBenchmark = Readonly<{
  data: EnkryptBenchmark;
  ingestedAt: number;
  verifiedCheckedAt: number | undefined;
}>;

function prepareEnkryptBenchmark(
  value: unknown,
  verification?: unknown
): PreparedEnkryptBenchmark | null {
  const result = EnkryptBenchmarkSchema.safeParse(value);
  if (!result.success) return null;
  const ingestedAt = Date.parse(result.data.ingestedAt);
  if (!Number.isFinite(ingestedAt)) return null;
  let verifiedCheckedAt: number | undefined;
  const verified = EnkryptVerificationSchema.safeParse(verification);
  if (verified.success) {
    const checkedAt = Date.parse(verified.data.checkedAt);
    if (
      Number.isFinite(checkedAt) &&
      checkedAt >= ingestedAt &&
      verified.data.scoreHash === fingerprintEnkryptScore(result.data)
    ) {
      verifiedCheckedAt = checkedAt;
    }
  }
  return { data: result.data, ingestedAt, verifiedCheckedAt };
}

function renderPreparedEnkryptBenchmark(
  prepared: PreparedEnkryptBenchmark,
  now: number
): EnkryptPublishedBenchmark | undefined {
  const { data, ingestedAt, verifiedCheckedAt } = prepared;
  if (!Number.isFinite(now) || !Number.isFinite(ingestedAt) || ingestedAt > now) return undefined;
  const lastCheckedAt =
    verifiedCheckedAt !== undefined && verifiedCheckedAt <= now ? verifiedCheckedAt : ingestedAt;
  const staleAfter = lastCheckedAt + ENKRYPT_STALE_AFTER_MS;
  return {
    ...data,
    lastCheckedAt: new Date(lastCheckedAt).toISOString(),
    staleAfter: new Date(staleAfter).toISOString(),
    freshness: now < staleAfter ? 'fresh' : 'stale',
  };
}

export function publishEnkryptBenchmark(
  value: unknown,
  now = Date.now(),
  verification?: unknown
): EnkryptPublishedBenchmark | undefined {
  if (!ENKRYPT_PUBLICATION_ENABLED) return undefined;
  const prepared = prepareEnkryptBenchmark(value, verification);
  return prepared ? renderPreparedEnkryptBenchmark(prepared, now) : undefined;
}

type PublicModel = Pick<ModelStats, 'openrouterId' | 'isActive' | 'isStealth'>;

export function isEnkryptPublicModel(
  model: PublicModel,
  customLlmIds: ReadonlySet<string>
): boolean {
  return (
    model.isActive === true &&
    model.isStealth === false &&
    !customLlmIds.has(model.openrouterId.toLowerCase())
  );
}

/** A shallow copy of `value` without the stored `enkrypt` member. */
function withoutStoredEnkrypt<T extends object>(value: T): Omit<T, 'enkrypt'> {
  const copy = { ...value };
  Reflect.deleteProperty(copy, 'enkrypt');
  return copy;
}

export function publishEnkryptModelStats<
  T extends PublicModel & Pick<ModelStats, 'benchmarks' | 'openrouterData'>,
>(stat: T, snapshot: ModelStatsCacheMetadata, verification?: unknown) {
  const openrouterData = withoutStoredEnkrypt(stat.openrouterData);
  const publishedStat = { ...stat, openrouterData };
  if (!stat.benchmarks) return publishedStat;
  const benchmarks = withoutStoredEnkrypt(stat.benchmarks);
  const now = Date.now();
  const enkrypt =
    ENKRYPT_PUBLICATION_ENABLED &&
    isModelStatsSnapshotFresh(snapshot, now) &&
    isEnkryptPublicModel(stat, snapshot.customLlmIds)
      ? publishEnkryptBenchmark(stat.benchmarks.enkrypt, now, verification)
      : undefined;
  return { ...publishedStat, benchmarks: enkrypt ? { ...benchmarks, enkrypt } : benchmarks };
}

type PreparedModelEntry = {
  base: ModelStats;
  strippedBenchmarks: Omit<NonNullable<ModelStats['benchmarks']>, 'enkrypt'> | null;
  eligible: boolean;
  verification: unknown;
  enkryptValue: unknown;
  /** `undefined` means parsing was skipped while publication was disabled or the snapshot stale. */
  enkrypt?: PreparedEnkryptBenchmark | null;
};

type SnapshotPublication = {
  createdAt: number;
  entries: PreparedModelEntry[];
};

export const ENKRYPT_PUBLICATION_CACHE_MAX_SNAPSHOTS = 32;

const publicationBySnapshot = new Map<ModelStatsSnapshot, SnapshotPublication>();

function clearPublicationCache(): void {
  publicationBySnapshot.clear();
}

subscribeModelStatsCacheInvalidation(clearPublicationCache);

function prepareModelEntry(
  entry: ModelStatsCacheEntry,
  customLlmIds: ReadonlySet<string>
): PreparedModelEntry {
  const { stat, verification } = entry;
  const openrouterData = withoutStoredEnkrypt(stat.openrouterData);
  if (!stat.benchmarks) {
    return {
      base: { ...stat, openrouterData },
      strippedBenchmarks: null,
      eligible: false,
      verification,
      enkryptValue: undefined,
      enkrypt: null,
    };
  }
  const strippedBenchmarks = withoutStoredEnkrypt(stat.benchmarks);
  return {
    base: { ...stat, openrouterData, benchmarks: strippedBenchmarks },
    strippedBenchmarks,
    eligible: isEnkryptPublicModel(stat, customLlmIds),
    verification,
    enkryptValue: stat.benchmarks.enkrypt,
  };
}

function prunePreparedEntries(now: number): void {
  for (const [snapshot, cached] of publicationBySnapshot) {
    const age = now - cached.createdAt;
    if (!(age >= 0 && age < MODEL_STATS_CACHE_TTL_MS)) publicationBySnapshot.delete(snapshot);
  }
}

function preparedEntriesFor(snapshot: ModelStatsSnapshot, now: number): PreparedModelEntry[] {
  prunePreparedEntries(now);
  const cached = publicationBySnapshot.get(snapshot);
  if (cached) return cached.entries;
  const entries = snapshot.entries
    .filter(({ stat }) => stat.isActive === true)
    .map(entry => prepareModelEntry(entry, snapshot.customLlmIds));
  if (!Number.isFinite(now)) return entries;
  while (publicationBySnapshot.size >= ENKRYPT_PUBLICATION_CACHE_MAX_SNAPSHOTS) {
    const oldest = publicationBySnapshot.keys().next().value;
    if (oldest === undefined) break;
    publicationBySnapshot.delete(oldest);
  }
  publicationBySnapshot.set(snapshot, { createdAt: now, entries });
  return entries;
}

function renderModelEntry(
  entry: PreparedModelEntry,
  snapshotFresh: boolean,
  enabled: boolean,
  now: number
): ModelStats {
  if (!entry.strippedBenchmarks || !snapshotFresh || !enabled || !entry.eligible) {
    return { ...entry.base };
  }
  if (entry.enkrypt === undefined) {
    entry.enkrypt = prepareEnkryptBenchmark(entry.enkryptValue, entry.verification);
  }
  const enkrypt = entry.enkrypt ? renderPreparedEnkryptBenchmark(entry.enkrypt, now) : undefined;
  if (!enkrypt) return { ...entry.base };
  return { ...entry.base, benchmarks: { ...entry.strippedBenchmarks, enkrypt } };
}

export function publishActiveEnkryptModelStats(snapshot: ModelStatsSnapshot): ModelStats[] {
  const now = Date.now();
  const entries = preparedEntriesFor(snapshot, now);
  const snapshotFresh = isModelStatsSnapshotFresh(snapshot, now);
  const enabled = ENKRYPT_PUBLICATION_ENABLED;
  return entries.map(entry => renderModelEntry(entry, snapshotFresh, enabled, now));
}
