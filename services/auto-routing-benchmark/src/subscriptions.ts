import * as z from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  BenchmarkPairSchema,
  benchmarkPairKey,
  resolveBenchmarkIdentity,
  type AutoRouter,
  type BenchmarkConfig,
  type BenchmarkPair,
  type BenchmarkProfileEntryStatus,
} from '@kilocode/auto-routing-contracts';
import { formatError } from './error-log';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
import { platformRegistryEntries, type BenchmarkModelCatalogSchema } from './platform-models';
import { getBenchmarkConfig } from './config';
import { listReadyCurrentProfilesForEntries } from './db';
import { hasMeasuringRun } from './profile-readiness';
import { hasUncoveredLivePlatformCaseRuns, platformCoverageStatements } from './paid-case-store';
import { variantToStorage } from './reasoning-effort';
import { currentProfileContextFromConfig } from './profiles';

const SnapshotSchema = z.array(
  z.object({
    model: z.string().min(1),
    pairs: z.array(BenchmarkPairSchema),
    servingPairs: z.array(BenchmarkPairSchema),
    resolutionError: z.string().nullable(),
  })
);
const StoredSnapshotSchema = z.object({ entries: SnapshotSchema, previousEntries: SnapshotSchema });
export type SubscriptionSnapshot = z.infer<typeof SnapshotSchema>;
export type SubscriptionOwner = { ownerType: 'platform' | 'user' | 'org'; ownerId: string };
export type PlatformSubscriptionOwner = { ownerType: 'platform'; ownerId: '' };
export const PLATFORM_SUBSCRIPTION_OWNER: PlatformSubscriptionOwner = {
  ownerType: 'platform',
  ownerId: '',
};

/**
 * Subscription snapshots are owned by the platform. Legacy owner-scoped rows stay readable
 * for provenance, but any write path must reject a non-platform or non-canonical owner.
 */
function assertPlatformSubscriptionOwner(
  owner: SubscriptionOwner
): asserts owner is PlatformSubscriptionOwner {
  if (owner.ownerType !== 'platform' || owner.ownerId !== '')
    throw new Error('Benchmark subscription snapshots are platform-owned.');
}
type SnapshotRow = {
  router: AutoRouter;
  owner_type: SubscriptionOwner['ownerType'];
  owner_id: string;
  revision: string;
  snapshot: string;
};

function uniquePairs(pairs: readonly BenchmarkPair[]): BenchmarkPair[] {
  return [...new Map(pairs.map(pair => [benchmarkPairKey(pair), pair])).values()];
}
export function snapshotPairs(snapshot: SubscriptionSnapshot, serving = false): BenchmarkPair[] {
  return uniquePairs(snapshot.flatMap(entry => (serving ? entry.servingPairs : entry.pairs)));
}
export function mapSubscriptionStatuses(
  snapshot: SubscriptionSnapshot,
  statuses: readonly BenchmarkProfileEntryStatus[]
): BenchmarkProfileEntryStatus[] {
  const byPair = new Map(statuses.map(status => [benchmarkPairKey(status.entry), status]));
  return snapshot.flatMap((selected): BenchmarkProfileEntryStatus[] =>
    selected.resolutionError
      ? [
          {
            entry: { model: selected.model, variant: null },
            status: 'failed' as const,
            failureReason: selected.resolutionError,
          },
        ]
      : selected.pairs.map(pair => ({
          ...(byPair.get(benchmarkPairKey(pair)) ?? {
            status: 'failed' as const,
            failureReason: 'Benchmark profile missing; retry to request it.',
          }),
          entry: { model: selected.model, variant: pair.variant },
        }))
  );
}
async function readRow(
  db: D1Database,
  router: AutoRouter,
  owner: SubscriptionOwner
): Promise<SnapshotRow | null> {
  return db
    .prepare(
      'SELECT router, owner_type, owner_id, revision, snapshot FROM benchmark_subscriptions WHERE router = ? AND owner_type = ? AND owner_id = ?'
    )
    .bind(router, owner.ownerType, owner.ownerId)
    .first<SnapshotRow>();
}
export async function loadSubscriptionSnapshot(
  db: D1Database,
  router: AutoRouter,
  owner: SubscriptionOwner
): Promise<SubscriptionSnapshot> {
  const row = await readRow(db, router, owner);
  if (!row) return [];
  return StoredSnapshotSchema.parse(JSON.parse(row.snapshot)).entries;
}
export function resolveSubscriptionSnapshot(
  models: readonly { model: string }[],
  previous: SubscriptionSnapshot,
  catalog: z.infer<typeof BenchmarkModelCatalogSchema> | null,
  daily = false,
  retryUnresolved = false
): SubscriptionSnapshot {
  const oldByModel = new Map(previous.map(entry => [entry.model, entry]));
  return models.map(({ model }) => {
    const old = oldByModel.get(model);
    if (old && !daily && !(retryUnresolved && old.pairs.length === 0)) return old;
    try {
      if (!catalog) throw new Error('Model resolution is unavailable.');
      const pairs = platformRegistryEntries({ deciderModels: [{ id: model }] }, catalog);
      if (!pairs.length || pairs.some(pair => pair.model.startsWith('~')))
        throw new Error('Alias target is unavailable.');
      return { model, pairs, servingPairs: old?.servingPairs ?? [], resolutionError: null };
    } catch {
      return {
        model,
        pairs: old?.pairs ?? [],
        servingPairs: old?.servingPairs ?? [],
        resolutionError: 'Model is unavailable in the executable benchmark catalog.',
      };
    }
  });
}
type StoredSnapshot = z.infer<typeof StoredSnapshotSchema>;

async function replaceSnapshot(
  db: D1Database,
  router: AutoRouter,
  owner: PlatformSubscriptionOwner,
  previous: SnapshotRow | null,
  snapshot: SubscriptionSnapshot,
  previousStored?: StoredSnapshot
): Promise<string | null> {
  assertPlatformSubscriptionOwner(owner);
  const old = previous
    ? (previousStored ?? StoredSnapshotSchema.parse(JSON.parse(previous.snapshot)))
    : { entries: [], previousEntries: [] };
  const membershipChanged =
    JSON.stringify(old.entries.map(entry => entry.model)) !==
    JSON.stringify(snapshot.map(entry => entry.model));
  const serialized = JSON.stringify({
    entries: snapshot,
    previousEntries: membershipChanged ? old.entries : old.previousEntries,
  });
  const models = JSON.stringify(snapshot.map(entry => entry.model));
  const platformGuard =
    ' AND NOT EXISTS (SELECT 1 FROM config_decider_models WHERE router = ? AND model NOT IN (SELECT value FROM json_each(?))) AND (SELECT COUNT(*) FROM config_decider_models WHERE router = ?) = json_array_length(?)';
  const guardBindings = [router, models, router, models];
  if (previous?.snapshot === serialized) {
    const current = await db
      .prepare(
        `SELECT revision FROM benchmark_subscriptions WHERE router = ? AND owner_type = ? AND owner_id = ? AND revision = ?${platformGuard}`
      )
      .bind(router, owner.ownerType, owner.ownerId, previous.revision, ...guardBindings)
      .first<{ revision: string }>();
    return current?.revision ?? null;
  }
  const revision = crypto.randomUUID();
  const now = new Date().toISOString();
  const result = previous
    ? await db
        .prepare(
          `UPDATE benchmark_subscriptions SET revision = ?, snapshot = ?, updated_at = ? WHERE router = ? AND owner_type = ? AND owner_id = ? AND revision = ?${platformGuard}`
        )
        .bind(
          revision,
          serialized,
          now,
          router,
          owner.ownerType,
          owner.ownerId,
          previous.revision,
          ...guardBindings
        )
        .run()
    : await db
        .prepare(
          `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE 1 = 1${platformGuard} ON CONFLICT DO NOTHING`
        )
        .bind(router, owner.ownerType, owner.ownerId, revision, serialized, now, ...guardBindings)
        .run();
  return (result.meta.changes ?? 0) > 0 ? revision : null;
}
const SUBSCRIPTION_CAS_ATTEMPTS = 4;

type SnapshotUpdateOutcome =
  | { status: 'updated'; snapshot: SubscriptionSnapshot }
  | { status: 'skipped' }
  | { status: 'exhausted' };

/**
 * Shared bounded compare-and-swap update for one owner's snapshot. A prefetched row is used
 * only on attempt 0; later attempts re-read. `build` returns null when there is nothing to
 * write. A changed snapshot's pairs are admitted before returning; an unchanged snapshot
 * revision keeps its existing admission but still latches any live uncovered case run.
 */
async function updateSubscriptionSnapshot(
  env: Env,
  config: BenchmarkConfig,
  router: AutoRouter,
  owner: PlatformSubscriptionOwner,
  prefetched: SnapshotRow | undefined,
  admit: boolean,
  build: (
    current: SnapshotRow | null,
    stored: StoredSnapshot
  ) => SubscriptionSnapshot | null | Promise<SubscriptionSnapshot | null>
): Promise<SnapshotUpdateOutcome> {
  assertPlatformSubscriptionOwner(owner);
  for (let attempt = 0; attempt < SUBSCRIPTION_CAS_ATTEMPTS; attempt++) {
    const current =
      attempt === 0 && prefetched ? prefetched : await readRow(env.BENCH_DB, router, owner);
    const stored = current
      ? StoredSnapshotSchema.parse(JSON.parse(current.snapshot))
      : { entries: [], previousEntries: [] };
    const snapshot = await build(current, stored);
    if (snapshot === null) return { status: 'skipped' };
    const previousRevision = current?.revision;
    const revision = await replaceSnapshot(
      env.BENCH_DB,
      router,
      owner,
      current,
      snapshot,
      current ? stored : undefined
    );
    if (!revision) continue;
    if (admit) {
      if (revision !== previousRevision)
        await admitSubscriptionPairs(
          env.BENCH_DB,
          config,
          owner,
          snapshotPairs(snapshot),
          revision
        );
      else await latchSubscriptionPairCoverage(env.BENCH_DB, config, snapshotPairs(snapshot));
    }
    return { status: 'updated', snapshot };
  }
  return { status: 'exhausted' };
}
export async function syncSubscriptionSnapshot(
  env: Env,
  config: BenchmarkConfig,
  owner: PlatformSubscriptionOwner,
  models: readonly { model: string }[],
  options: {
    daily?: boolean;
    fetchImpl?: typeof fetch;
    admit?: boolean;
    retryUnresolved?: boolean;
    restorePrevious?: boolean;
    catalog?: z.infer<typeof BenchmarkModelCatalogSchema>;
    /** The invocation that owns this snapshot, handed to every secret read it reaches. */
    ctx?: SecretsExecutionContext;
  } = {}
): Promise<SubscriptionSnapshot> {
  assertPlatformSubscriptionOwner(owner);
  const outcome = await updateSubscriptionSnapshot(
    env,
    config,
    config.router,
    owner,
    undefined,
    options.admit !== false,
    async (previous, stored) => {
      if (!previous && models.length === 0) return null;
      const old = options.restorePrevious
        ? [...stored.previousEntries, ...stored.entries]
        : stored.entries;
      return resolveSnapshotEntries(env, config, models, old, options);
    }
  );
  if (outcome.status === 'exhausted')
    throw new Error('Benchmark subscriptions changed concurrently; retry the request.');
  if (outcome.status === 'skipped') return [];
  return outcome.snapshot;
}

async function resolveSnapshotEntries(
  env: Env,
  config: BenchmarkConfig,
  models: readonly { model: string }[],
  old: SubscriptionSnapshot,
  options: {
    daily?: boolean;
    fetchImpl?: typeof fetch;
    retryUnresolved?: boolean;
    catalog?: z.infer<typeof BenchmarkModelCatalogSchema>;
    ctx?: SecretsExecutionContext;
  }
): Promise<SubscriptionSnapshot> {
  const needsResolution =
    options.daily ||
    models.some(
      model =>
        !old.some(
          entry =>
            entry.model === model.model && (!options.retryUnresolved || entry.pairs.length > 0)
        )
    );
  const catalog = needsResolution
    ? (options.catalog ??
      (await fetchExecutableBenchmarkModelCatalog(
        env,
        resolveBenchmarkIdentity(config),
        options.fetchImpl,
        undefined,
        options.ctx
      )))
    : null;
  return resolveSubscriptionSnapshot(models, old, catalog, options.daily, options.retryUnresolved);
}

/**
 * Resolves an owner's subscription snapshot for display without writing a subscription row.
 * Legacy owner rows stay readable for provenance while all production writes are platform-only.
 */
export async function previewSubscriptionSnapshot(
  env: Env,
  config: BenchmarkConfig,
  owner: SubscriptionOwner,
  models: readonly { model: string }[],
  options: {
    fetchImpl?: typeof fetch;
    restorePrevious?: boolean;
    catalog?: z.infer<typeof BenchmarkModelCatalogSchema>;
    ctx?: SecretsExecutionContext;
  } = {}
): Promise<SubscriptionSnapshot> {
  const row = await readRow(env.BENCH_DB, config.router, owner);
  const stored = row
    ? StoredSnapshotSchema.parse(JSON.parse(row.snapshot))
    : { entries: [], previousEntries: [] };
  const old = options.restorePrevious
    ? [...stored.previousEntries, ...stored.entries]
    : stored.entries;
  return resolveSnapshotEntries(env, config, models, old, options);
}

/**
 * Latch platform coverage on live uncovered case runs of an unchanged snapshot's pairs.
 * Returning without a batch when nothing is uncovered keeps an idle snapshot sync
 * write-free without leaving a queued row uncovered for an already-enrolled pair.
 */
async function latchSubscriptionPairCoverage(
  db: D1Database,
  config: BenchmarkConfig,
  pairs: readonly BenchmarkPair[]
): Promise<void> {
  if (!pairs.length) return;
  const { engineIdentity, repetitions } = currentProfileContextFromConfig(config);
  const needsCoverage = await hasUncoveredLivePlatformCaseRuns(db, {
    engineIdentity,
    pairs: pairs.map(pair => ({
      model: pair.model,
      variant: variantToStorage(pair.variant),
    })),
  });
  if (!needsCoverage) return;
  await db.batch(
    pairs.flatMap(pair =>
      platformCoverageStatements(db, {
        membership: {
          router: config.router,
          engineIdentity,
          model: pair.model,
          variant: variantToStorage(pair.variant),
          repetitions,
        },
      })
    )
  );
}

/**
 * Record one snapshot revision's pairs in the registry and latch platform coverage on any
 * live case run of a pair that just joined the platform pool — all in one D1 batch.
 *
 * A pair is enrolled for automatic measurement only by the platform flag. That is the whole
 * cutover: no subscription, pool edit or alias move starts a run.
 *
 * Under just-in-time billing the membership flip and the coverage latch must commit
 * together: a case request between two batches could be charged to the wrong payer.
 */
async function admitSubscriptionPairs(
  db: D1Database,
  config: BenchmarkConfig,
  owner: PlatformSubscriptionOwner,
  pairs: readonly BenchmarkPair[],
  revision: string
): Promise<void> {
  assertPlatformSubscriptionOwner(owner);
  const now = new Date().toISOString();
  if (!pairs.length) return;
  const { engineIdentity, repetitions } = currentProfileContextFromConfig(config);
  const claims = pairs.map(pair =>
    db
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status, requested_at, updated_at, platform_requested, user_requested) SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, 1, 0 WHERE EXISTS (SELECT 1 FROM benchmark_subscriptions WHERE router = ? AND owner_type = ? AND owner_id = ? AND revision = ?) ON CONFLICT (router, model, variant, engine_identity, repetitions) DO UPDATE SET platform_requested = 1, requested_at = CASE WHEN platform_requested = 0 THEN excluded.requested_at ELSE requested_at END WHERE platform_requested = 0`
      )
      .bind(
        config.router,
        pair.model,
        pair.variant ?? '',
        engineIdentity,
        repetitions,
        now,
        now,
        config.router,
        owner.ownerType,
        owner.ownerId,
        revision
      )
  );
  // Same guarded latch: only a pair the registry still marks as a platform member may
  // newly cover its live case runs, and only in the same statement. A replaced snapshot
  // therefore cannot latch a pair the platform has since removed, while a generation that is
  // already covered keeps its sticky latch.
  const coverage = pairs.flatMap(pair =>
    platformCoverageStatements(db, {
      membership: {
        router: config.router,
        engineIdentity,
        model: pair.model,
        variant: variantToStorage(pair.variant),
        repetitions,
      },
    })
  );
  await db.batch([...claims, ...coverage]);
}
const DailyAliasSyncRowSchema = z.object({
  day: z.string(),
  attempts: z.number().int().nonnegative(),
  platform_status: z.enum(['pending', 'ok', 'failed']),
  platform_error: z.string().nullable(),
  owner_done: z.number().int().nonnegative(),
});
type DailyAliasSyncRow = z.infer<typeof DailyAliasSyncRowSchema>;

/**
 * Work bounds for one day's alias sync. `attempts` counts platform resolutions only, so a
 * day of catalog failures stops retrying instead of trying every minute until midnight.
 * Only the platform subscription is reconciled daily; legacy owner rows are read-only.
 */
const DAILY_ALIAS_ATTEMPT_LIMIT = 30;

/** A step that failed this attempt but has attempts left today is `pending`, not `failed`. */
export type DailyAliasPlatform = { attempts: number } & (
  | { status: 'ok' }
  | { status: 'pending' | 'failed'; error: string }
);
export type DailyAliasOwners = { reconciled: number; pages: number } & { status: 'ok' };
export type DailyAliasReconcileResult = {
  router: AutoRouter;
  day: string;
  platform: DailyAliasPlatform;
  owners: DailyAliasOwners;
};

type DailyAliasOptions = {
  fetchImpl?: typeof fetch;
  now?: Date;
  /** The invocation that owns this pass, handed to every secret read it reaches. */
  ctx?: SecretsExecutionContext;
};
type DailyAliasProgress = {
  day: string;
  attempts: number;
  platformStatus: 'pending' | 'ok' | 'failed';
  platformError: string | null;
  ownerDone: boolean;
};

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function errorMessage(error: unknown): string {
  return formatError(error).error;
}

function emptyProgress(day: string): DailyAliasProgress {
  return {
    day,
    attempts: 0,
    platformStatus: 'pending',
    platformError: null,
    ownerDone: false,
  };
}

async function readDailyAliasProgress(
  db: D1Database,
  router: AutoRouter,
  day: string
): Promise<DailyAliasProgress | null> {
  const row = await db
    .prepare(
      'SELECT day, attempts, platform_status, platform_error, owner_done FROM benchmark_daily_alias_sync WHERE router = ?'
    )
    .bind(router)
    .first<DailyAliasSyncRow>();
  if (!row) return null;
  const stored = DailyAliasSyncRowSchema.parse(row);
  if (stored.day !== day) return null;
  return {
    day,
    attempts: stored.attempts,
    platformStatus: stored.platform_status,
    platformError: stored.platform_error,
    ownerDone: stored.owner_done !== 0,
  };
}

/** Starts today's row, keeping an existing one for the same day. */
async function startDailyAliasProgress(
  db: D1Database,
  router: AutoRouter,
  day: string,
  nowIso: string
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO benchmark_daily_alias_sync (router, day, attempts, platform_status, platform_error, owner_cursor_type, owner_cursor_id, owner_pages, owner_done, updated_at)
       VALUES (?, ?, 0, 'pending', NULL, NULL, NULL, 0, 1, ?)
       ON CONFLICT (router) DO UPDATE SET day = excluded.day, attempts = 0, platform_status = 'pending', platform_error = NULL, owner_cursor_type = NULL, owner_cursor_id = NULL, owner_pages = 0, owner_done = 1, updated_at = excluded.updated_at
       WHERE benchmark_daily_alias_sync.day != excluded.day`
    )
    .bind(router, day, nowIso)
    .run();
}

async function savePlatformOutcome(
  db: D1Database,
  router: AutoRouter,
  progress: DailyAliasProgress,
  nowIso: string
): Promise<void> {
  await db
    .prepare(
      'UPDATE benchmark_daily_alias_sync SET attempts = ?, platform_status = ?, platform_error = ?, owner_done = 1, updated_at = ? WHERE router = ? AND day = ?'
    )
    .bind(
      progress.attempts,
      progress.platformStatus,
      progress.platformError,
      nowIso,
      router,
      progress.day
    )
    .run();
}

function aliasStepResult(
  router: AutoRouter,
  progress: DailyAliasProgress
): DailyAliasReconcileResult {
  return {
    router,
    day: progress.day,
    platform:
      progress.platformStatus === 'ok'
        ? { status: 'ok', attempts: progress.attempts }
        : {
            status: progress.platformStatus === 'failed' ? 'failed' : 'pending',
            attempts: progress.attempts,
            error: progress.platformError ?? 'Model resolution is unavailable.',
          },
    owners: { status: 'ok', reconciled: 0, pages: 0 },
  };
}

/**
 * Advances one day's alias sync by a bounded unit: re-resolve the platform aliases if they
 * are not yet resolved today. Legacy owner-scoped snapshots are read-only provenance and are
 * never scanned, mutated, or admitted here. `continueDailyReconcile` retries what is left on
 * later ticks until the day's attempt budget is spent.
 */
async function reconcileDailyAliases(
  env: Env,
  router: AutoRouter,
  day: string,
  progress: DailyAliasProgress,
  options: DailyAliasOptions
): Promise<DailyAliasReconcileResult> {
  const nowIso = (options.now ?? new Date()).toISOString();
  const config = await getBenchmarkConfig(env.BENCH_DB, router);
  if (!config) {
    return {
      router,
      day,
      platform: {
        status: 'pending',
        attempts: progress.attempts,
        error: 'Router is not configured.',
      },
      owners: { status: 'ok', reconciled: 0, pages: 0 },
    };
  }
  const platformExhausted =
    progress.platformStatus !== 'ok' && progress.attempts >= DAILY_ALIAS_ATTEMPT_LIMIT;
  if (platformExhausted && progress.platformStatus === 'pending')
    progress.platformStatus = 'failed';
  if (progress.platformStatus !== 'pending') {
    if (!progress.ownerDone) {
      await savePlatformOutcome(env.BENCH_DB, router, progress, nowIso);
      progress.ownerDone = true;
    }
    return aliasStepResult(router, progress);
  }

  let catalog: z.infer<typeof BenchmarkModelCatalogSchema> | null = null;
  let catalogError = 'Model resolution is unavailable.';
  try {
    catalog = await fetchExecutableBenchmarkModelCatalog(
      env,
      resolveBenchmarkIdentity(config),
      options.fetchImpl,
      undefined,
      options.ctx
    );
  } catch (error) {
    catalogError = formatError(error).error;
  }

  if (!catalog) {
    progress.platformError = catalogError;
    progress.attempts += 1;
  } else {
    try {
      await syncSubscriptionSnapshot(
        env,
        config,
        PLATFORM_SUBSCRIPTION_OWNER,
        config.deciderModels.map(model => ({ model: model.id })),
        { daily: true, catalog, ctx: options.ctx }
      );
      progress.platformStatus = 'ok';
      progress.platformError = null;
    } catch (error) {
      progress.platformError = errorMessage(error);
      progress.attempts += 1;
      console.warn(
        JSON.stringify({
          event: 'benchmark_subscription_daily_failed',
          category: 'platform_sync',
          router,
        })
      );
    }
  }
  if (progress.platformStatus !== 'ok' && progress.attempts >= DAILY_ALIAS_ATTEMPT_LIMIT)
    progress.platformStatus = 'failed';

  await savePlatformOutcome(env.BENCH_DB, router, progress, nowIso);
  progress.ownerDone = true;
  return aliasStepResult(router, progress);
}

/** Starts today's alias sync, or resumes one already started today. */
export async function dailyReconcileSubscriptions(
  env: Env,
  router: AutoRouter,
  options: DailyAliasOptions = {}
): Promise<DailyAliasReconcileResult> {
  const now = options.now ?? new Date();
  const day = utcDay(now);
  await startDailyAliasProgress(env.BENCH_DB, router, day, now.toISOString());
  const progress = (await readDailyAliasProgress(env.BENCH_DB, router, day)) ?? emptyProgress(day);
  return reconcileDailyAliases(env, router, day, progress, options);
}

/**
 * Continues a daily alias sync the daily cron started today. Returns null before the daily
 * cron has run for the day, and once nothing is left, so the minute tick does no work.
 */
export async function continueDailyReconcile(
  env: Env,
  router: AutoRouter,
  options: DailyAliasOptions = {}
): Promise<DailyAliasReconcileResult | null> {
  const now = options.now ?? new Date();
  const day = utcDay(now);
  const progress = await readDailyAliasProgress(env.BENCH_DB, router, day);
  if (!progress) return null;
  // Once the platform step is settled there is no owner reconciliation left to do, so an
  // in-flight legacy row with owner_done = 0 must not keep the minute tick working. Settle
  // that flag once so older workers stop paging legacy owner subscriptions during rollout.
  const platformSettled =
    progress.platformStatus !== 'pending' || progress.attempts >= DAILY_ALIAS_ATTEMPT_LIMIT;
  if (platformSettled) {
    if (!progress.ownerDone) {
      if (progress.platformStatus === 'pending') progress.platformStatus = 'failed';
      await savePlatformOutcome(env.BENCH_DB, router, progress, now.toISOString());
    }
    return null;
  }
  return reconcileDailyAliases(env, router, day, progress, options);
}
export type PlatformPublishHold = {
  model: string;
  reason: 'resolution_error' | 'replacement_pending';
  pendingPairs: BenchmarkPair[];
};

export type PlatformPublishHoldClassification =
  | { model: string; reason: 'resolution_error'; error: string }
  | { model: string; reason: 'replacement_pending'; held: BenchmarkPair[] }
  | null;

/**
 * Classifies whether a subscription entry holds routing-table publishing. A non-null
 * resolution error (including the empty string) always wins over a moved target.
 */
export function classifyPlatformPublishHold(
  entry: SubscriptionSnapshot[number]
): PlatformPublishHoldClassification {
  if (!entry.model.startsWith('~') || entry.servingPairs.length === 0) return null;
  if (entry.resolutionError !== null) {
    return { model: entry.model, reason: 'resolution_error', error: entry.resolutionError };
  }
  const targetKeys = new Set(entry.pairs.map(benchmarkPairKey));
  const held = entry.servingPairs.filter(pair => !targetKeys.has(benchmarkPairKey(pair)));
  if (held.length > 0) return { model: entry.model, reason: 'replacement_pending', held };
  return null;
}

/**
 * A moved platform alias holds the routing-table publish until every pair of its new
 * target is ready. A pair that is neither ready nor part of the work this drain is about
 * to claim (for example a settled failed variant) cannot become ready from this run, so
 * starting one would spend without ever publishing. Returns the first blocking alias, or
 * null when this drain's claimable work can clear every hold.
 */
export function platformSubscriptionPublishHold(
  snapshot: SubscriptionSnapshot,
  readyPairs: readonly BenchmarkPair[],
  claimablePairs: readonly BenchmarkPair[]
): PlatformPublishHold | null {
  const readyKeys = new Set(readyPairs.map(benchmarkPairKey));
  const claimableKeys = new Set(claimablePairs.map(benchmarkPairKey));
  for (const entry of snapshot) {
    const hold = classifyPlatformPublishHold(entry);
    if (!hold) continue;
    if (hold.reason === 'resolution_error') {
      return { model: entry.model, reason: 'resolution_error', pendingPairs: [] };
    }
    const pendingPairs = entry.pairs.filter(
      pair => !readyKeys.has(benchmarkPairKey(pair)) && !claimableKeys.has(benchmarkPairKey(pair))
    );
    if (pendingPairs.length > 0) {
      return { model: entry.model, reason: 'replacement_pending', pendingPairs };
    }
  }
  return null;
}

export async function readPlatformSubscriptionPublishHold(
  db: D1Database,
  config: BenchmarkConfig,
  claimablePairs: readonly BenchmarkPair[]
): Promise<PlatformPublishHold | null> {
  const row = await readRow(db, config.router, PLATFORM_SUBSCRIPTION_OWNER);
  if (!row) return null;
  const snapshot = StoredSnapshotSchema.parse(JSON.parse(row.snapshot)).entries;
  const heldEntries = snapshot.filter(entry => classifyPlatformPublishHold(entry) !== null);
  if (heldEntries.length === 0) return null;
  const ready = await listReadyCurrentProfilesForEntries(
    db,
    currentProfileContextFromConfig(config),
    snapshotPairs(heldEntries)
  );
  const readyPairs = ready
    .filter(entry => hasMeasuringRun(entry.run_id))
    .map(entry => ({ model: entry.model, variant: entry.variant || null }));
  return platformSubscriptionPublishHold(snapshot, readyPairs, claimablePairs);
}

export async function servingSubscriptionSnapshot(
  db: D1Database,
  config: BenchmarkConfig,
  owner: SubscriptionOwner
): Promise<SubscriptionSnapshot> {
  let platformOwner: PlatformSubscriptionOwner | null = null;
  if (owner.ownerType === 'platform') {
    assertPlatformSubscriptionOwner(owner);
    platformOwner = owner;
  }
  const row = await readRow(db, config.router, owner);
  if (!row) return [];
  const stored = StoredSnapshotSchema.parse(JSON.parse(row.snapshot));
  const snapshot = stored.entries;
  const candidates = snapshotPairs(snapshot);
  const ready = await listReadyCurrentProfilesForEntries(
    db,
    currentProfileContextFromConfig(config),
    candidates
  );
  const readyKeys = new Set(
    ready
      .filter(entry => hasMeasuringRun(entry.run_id))
      .map(entry => benchmarkPairKey({ model: entry.model, variant: entry.variant || null }))
  );
  const promoted = snapshot.map(entry => {
    if (entry.resolutionError !== null || entry.pairs.length === 0) return entry;
    const targetKeys = new Set(entry.pairs.map(benchmarkPairKey));
    const readyPairs = entry.pairs.filter(pair => readyKeys.has(benchmarkPairKey(pair)));
    // A serving pair leaves only once its replacement is ready: the whole new target set,
    // or — when the target did not move — that same pair measured again. A failed or
    // re-running measurement therefore keeps serving its previous result.
    const movedAway = entry.servingPairs.filter(pair => !targetKeys.has(benchmarkPairKey(pair)));
    if (movedAway.length > 0) {
      if (readyPairs.length === entry.pairs.length) return { ...entry, servingPairs: readyPairs };
      console.warn(
        JSON.stringify({
          event: 'benchmark_alias_serving_held',
          model: entry.model,
          reason: 'replacement_pending',
          held: movedAway,
          pending: entry.pairs.filter(pair => !readyKeys.has(benchmarkPairKey(pair))),
        })
      );
      return entry;
    }
    const kept = entry.servingPairs.filter(pair => !readyKeys.has(benchmarkPairKey(pair)));
    if (kept.length > 0)
      console.warn(
        JSON.stringify({
          event: 'benchmark_alias_serving_held',
          model: entry.model,
          reason: 'readiness_lost',
          held: kept,
        })
      );
    return { ...entry, servingPairs: uniquePairs([...readyPairs, ...kept]) };
  });
  if (platformOwner) {
    if (!(await replaceSnapshot(db, config.router, platformOwner, row, promoted, stored)))
      throw new Error('Benchmark subscriptions changed during table assembly.');
  }
  return promoted;
}
