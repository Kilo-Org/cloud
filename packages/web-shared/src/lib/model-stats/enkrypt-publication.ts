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
  onModelStatsCacheInvalidate,
  type ModelStatsCacheMetadata,
} from './model-stats-cache';

export type PreparedBenchmark = Readonly<{
  data: EnkryptBenchmark;
  ingestedAt: number;
}>;

export function prepareEnkryptBenchmark(value: unknown): PreparedBenchmark | undefined {
  const result = EnkryptBenchmarkSchema.safeParse(value);
  if (!result.success) return undefined;
  const ingestedAt = Date.parse(result.data.ingestedAt);
  if (!Number.isFinite(ingestedAt)) return undefined;
  return { data: result.data, ingestedAt };
}

export function verifiedCheckAt(
  benchmark: PreparedBenchmark,
  scoreHash: () => string,
  verification: unknown
): number | undefined {
  const verified = EnkryptVerificationSchema.safeParse(verification);
  if (!verified.success) return undefined;
  const checkedAt = Date.parse(verified.data.checkedAt);
  if (!(checkedAt >= benchmark.ingestedAt)) return undefined;
  if (verified.data.scoreHash !== scoreHash()) return undefined;
  return checkedAt;
}

export function publishPreparedEnkryptBenchmark(
  benchmark: PreparedBenchmark,
  lastCheckedAt: number,
  now: number
): EnkryptPublishedBenchmark {
  const staleAfter = lastCheckedAt + ENKRYPT_STALE_AFTER_MS;
  return {
    ...benchmark.data,
    lastCheckedAt: new Date(lastCheckedAt).toISOString(),
    staleAfter: new Date(staleAfter).toISOString(),
    freshness: now < staleAfter ? 'fresh' : 'stale',
  };
}

/**
 * Publishes a stored Enkrypt benchmark as a fresh/stale snapshot view.
 *
 * Rejects benchmarks that fail schema validation, have a non-finite `now`, or
 * were ingested after `now`. A verification is accepted only when it is
 * schema-valid, its `checkedAt` is at least the benchmark's `ingestedAt` and at
 * most `now`, and its `scoreHash` matches the benchmark score fingerprint.
 * Otherwise `lastCheckedAt` falls back to `ingestedAt`. Freshness is
 * `now < lastCheckedAt + ENKRYPT_STALE_AFTER_MS`; a verified check updates
 * freshness without implying re-evaluation. Inputs are not mutated.
 */
export function publishEnkryptBenchmark(
  value: unknown,
  now = Date.now(),
  verification?: unknown
): EnkryptPublishedBenchmark | undefined {
  const benchmark = prepareEnkryptBenchmark(value);
  if (!benchmark || !Number.isFinite(now) || benchmark.ingestedAt > now) return undefined;
  const checkedAt = verifiedCheckAt(
    benchmark,
    () => fingerprintEnkryptScore(benchmark.data),
    verification
  );
  const lastCheckedAt =
    checkedAt !== undefined && checkedAt <= now ? checkedAt : benchmark.ingestedAt;
  return publishPreparedEnkryptBenchmark(benchmark, lastCheckedAt, now);
}

type PublicModel = Pick<ModelStats, 'openrouterId' | 'isActive' | 'isStealth'>;
type StatModel = PublicModel & Pick<ModelStats, 'benchmarks' | 'openrouterData'>;

/**
 * Returns whether a model may publish Enkrypt data: it must be active
 * (`isActive === true`), non-stealth (`isStealth === false`), and its lowercased
 * `openrouterId` must not appear in `customLlmIds` (already lowercased).
 */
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

type VerificationSignature = Readonly<{
  value: unknown;
  checkedAt: unknown;
  scoreHash: unknown;
}>;

function verificationSignature(verification: unknown): VerificationSignature {
  if (verification !== null && typeof verification === 'object') {
    const record = verification as Record<string, unknown>;
    return {
      value: verification,
      checkedAt: record.checkedAt,
      scoreHash: record.scoreHash,
    };
  }
  return { value: verification, checkedAt: undefined, scoreHash: undefined };
}

function sameVerification(left: VerificationSignature, right: VerificationSignature): boolean {
  return (
    left.value === right.value &&
    Object.is(left.checkedAt, right.checkedAt) &&
    Object.is(left.scoreHash, right.scoreHash)
  );
}

type VariantKey = 'ingestedFresh' | 'ingestedStale' | 'checkedFresh' | 'checkedStale';

type CachedStatEntry = {
  readonly publishedStat: unknown;
  readonly withoutEnkrypt: unknown;
  readonly benchmarks: unknown;
  readonly hasBenchmarks: boolean;
  readonly canPublish: boolean;
  preparedBenchmark: PreparedBenchmark | null | undefined;
  scoreHash: string | undefined;
  verificationSignature: VerificationSignature;
  verificationResolved: boolean;
  checkedAt: number | undefined;
  variants: Partial<Record<VariantKey, unknown>>;
};

function createStatEntry(stat: StatModel, snapshot: ModelStatsCacheMetadata): CachedStatEntry {
  const openrouterData = withoutStoredEnkrypt(stat.openrouterData);
  const publishedStat = { ...stat, openrouterData };
  if (!stat.benchmarks) {
    return {
      publishedStat,
      withoutEnkrypt: publishedStat,
      benchmarks: undefined,
      hasBenchmarks: false,
      canPublish: false,
      preparedBenchmark: undefined,
      scoreHash: undefined,
      verificationSignature: verificationSignature(undefined),
      verificationResolved: false,
      checkedAt: undefined,
      variants: {},
    };
  }
  const benchmarks = withoutStoredEnkrypt(stat.benchmarks);
  return {
    publishedStat,
    withoutEnkrypt: { ...publishedStat, benchmarks },
    benchmarks,
    hasBenchmarks: true,
    canPublish: isEnkryptPublicModel(stat, snapshot.customLlmIds),
    preparedBenchmark: undefined,
    scoreHash: undefined,
    verificationSignature: verificationSignature(undefined),
    verificationResolved: false,
    checkedAt: undefined,
    variants: {},
  };
}

function resolveCheckedAt(
  entry: CachedStatEntry,
  benchmark: PreparedBenchmark,
  verification: unknown
): number | undefined {
  const signature = verificationSignature(verification);
  if (entry.verificationResolved && sameVerification(entry.verificationSignature, signature)) {
    return entry.checkedAt;
  }
  entry.verificationSignature = signature;
  entry.verificationResolved = true;
  entry.checkedAt = verifiedCheckAt(
    benchmark,
    () => {
      entry.scoreHash ??= fingerprintEnkryptScore(benchmark.data);
      return entry.scoreHash;
    },
    verification
  );
  delete entry.variants.checkedFresh;
  delete entry.variants.checkedStale;
  return entry.checkedAt;
}

type SnapshotPublicationCache = {
  readonly createdAt: number;
  readonly entries: Map<object, CachedStatEntry>;
};

const MAX_CACHED_SNAPSHOTS = 4;
const MAX_ENTRIES_PER_SNAPSHOT = 2048;

const publicationCaches = new Map<object, SnapshotPublicationCache>();

function publicationCacheFor(
  snapshot: ModelStatsCacheMetadata,
  now: number
): SnapshotPublicationCache {
  const existing = publicationCaches.get(snapshot);
  const age = existing ? now - existing.createdAt : 0;
  if (existing && age >= 0 && age < MODEL_STATS_CACHE_TTL_MS) return existing;
  if (existing) publicationCaches.delete(snapshot);
  const created: SnapshotPublicationCache = { createdAt: now, entries: new Map() };
  publicationCaches.set(snapshot, created);
  while (publicationCaches.size > MAX_CACHED_SNAPSHOTS) {
    const oldest = publicationCaches.keys().next().value;
    if (oldest === undefined) break;
    publicationCaches.delete(oldest);
  }
  return created;
}

function statEntryFor(
  snapshotCache: SnapshotPublicationCache,
  stat: StatModel,
  snapshot: ModelStatsCacheMetadata
): CachedStatEntry {
  const existing = snapshotCache.entries.get(stat);
  if (existing) return existing;
  const entry = createStatEntry(stat, snapshot);
  snapshotCache.entries.set(stat, entry);
  while (snapshotCache.entries.size > MAX_ENTRIES_PER_SNAPSHOT) {
    const oldest = snapshotCache.entries.keys().next().value;
    if (oldest === undefined) break;
    snapshotCache.entries.delete(oldest);
  }
  return entry;
}

/**
 * Clears every cached snapshot publication. Registered as a model-stats cache
 * invalidation listener so publications stay coherent with the stats cache.
 */
export function invalidateEnkryptPublicationCache(): void {
  publicationCaches.clear();
}

onModelStatsCacheInvalidate(invalidateEnkryptPublicationCache);

type PublishedBenchmarks<B> = B extends object
  ? Omit<B, 'enkrypt'> & { enkrypt?: EnkryptPublishedBenchmark }
  : B;

type PublishedModelStats<T extends StatModel> = Omit<T, 'openrouterData' | 'benchmarks'> & {
  openrouterData: Omit<T['openrouterData'], 'enkrypt'>;
  benchmarks: PublishedBenchmarks<T['benchmarks']>;
};

/**
 * Returns `stat` with stored `enkrypt` data stripped from `openrouterData` and
 * with a published `benchmarks.enkrypt` view when publication is eligible.
 *
 * Publication requires a fresh snapshot, a benchmark-bearing stat, an eligible
 * public model, and a schema-valid benchmark not ingested after `now`.
 * Per-snapshot and per-stat variants are cached within
 * `MODEL_STATS_CACHE_TTL_MS` (bounded to `MAX_CACHED_SNAPSHOTS` snapshots and
 * `MAX_ENTRIES_PER_SNAPSHOT` entries); when ineligible, the stripped stat is
 * returned. Inputs are not mutated.
 */
export function publishEnkryptModelStats<
  T extends PublicModel & Pick<ModelStats, 'benchmarks' | 'openrouterData'>,
>(stat: T, snapshot: ModelStatsCacheMetadata, verification?: unknown): PublishedModelStats<T> {
  const now = Date.now();
  const snapshotCache = publicationCacheFor(snapshot, now);
  const entry = statEntryFor(snapshotCache, stat, snapshot);
  if (!entry.hasBenchmarks || !entry.canPublish || !isModelStatsSnapshotFresh(snapshot)) {
    return entry.withoutEnkrypt as PublishedModelStats<T>;
  }
  if (entry.preparedBenchmark === undefined) {
    const stored = stat.benchmarks as { enkrypt?: unknown };
    entry.preparedBenchmark = prepareEnkryptBenchmark(stored.enkrypt) ?? null;
  }
  const benchmark = entry.preparedBenchmark;
  if (!benchmark || !Number.isFinite(now) || benchmark.ingestedAt > now) {
    return entry.withoutEnkrypt as PublishedModelStats<T>;
  }
  const checkedAt = resolveCheckedAt(entry, benchmark, verification);
  const verified = checkedAt !== undefined && checkedAt <= now;
  const lastCheckedAt = verified ? checkedAt : benchmark.ingestedAt;
  const staleAfter = lastCheckedAt + ENKRYPT_STALE_AFTER_MS;
  const fresh = now < staleAfter;
  const variantKey: VariantKey = verified
    ? fresh
      ? 'checkedFresh'
      : 'checkedStale'
    : fresh
      ? 'ingestedFresh'
      : 'ingestedStale';
  let published = entry.variants[variantKey];
  if (published === undefined) {
    published = {
      ...(entry.withoutEnkrypt as Record<string, unknown>),
      benchmarks: {
        ...(entry.benchmarks as Record<string, unknown>),
        enkrypt: publishPreparedEnkryptBenchmark(benchmark, lastCheckedAt, now),
      },
    };
    entry.variants[variantKey] = published;
  }
  return published as PublishedModelStats<T>;
}
