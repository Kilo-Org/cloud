import {
  BENCHMARK_CONTAINER_BUDGET,
  BenchmarkSchedulerLimitSchema,
  type BenchmarkProfileFailureClass,
  type BenchmarkSchedulerConfigResponse,
  type BenchmarkSchedulerOverrides,
  type BenchmarkSchedulerSetting,
  type BenchmarkSchedulerSettingKey,
} from '@kilocode/auto-routing-contracts';
import * as z from 'zod';
import { sha256Hex } from '@kilocode/worker-utils';
import type { BenchmarkLaneFailureClass } from './profile-failure';
import {
  livePendingRecoveryCondition,
  settledPendingRecoveryCutoffIso,
} from './settled-pending-recovery';
import { LIVE_BENCHMARK_CHUNK_STATUS_SQL } from './profile-entry-claims';
import {
  DEPLOY_INTENT_LEASE_ID,
  DISPATCH_LEASE_ID,
  INITIALIZATION_LEASE_ID,
} from './scheduler-dispatch-lock.js';

export type PaidExecutionKey = {
  runId: string;
  model: string;
  variant: string;
  rep: number;
  caseId: string;
  token: string;
  attemptStartedAt?: number;
};

const positiveLimit = BenchmarkSchedulerLimitSchema;
const SchedulerConfigSchema = z.object({
  slots: positiveLimit.default(BENCHMARK_CONTAINER_BUDGET),
  modelConcurrency: positiveLimit.default(12),
  modelLimits: z.record(z.string(), positiveLimit).default({}),
  shares: z
    .object({
      'efficient/platform': positiveLimit.default(2),
      'frontier/platform': positiveLimit.default(2),
      'efficient/user': positiveLimit.default(1),
      'frontier/user': positiveLimit.default(1),
    })
    .default({
      'efficient/platform': 2,
      'frontier/platform': 2,
      'efficient/user': 1,
      'frontier/user': 1,
    }),
});

export type SchedulerConfig = z.infer<typeof SchedulerConfigSchema>;
export function schedulerConfig(raw?: string): SchedulerConfig {
  return SchedulerConfigSchema.parse(raw ? JSON.parse(raw) : {});
}

type ResolvedSchedulerConfig = {
  config: SchedulerConfig;
  settings: BenchmarkSchedulerConfigResponse['settings'];
};

/** Each overridable limit resolves admin override, then `BENCHMARK_SCHEDULER_CONFIG`, then default. */
export function resolveSchedulerConfig(
  envConfig: string | undefined,
  overrides: BenchmarkSchedulerOverrides
): ResolvedSchedulerConfig {
  const env = z.record(z.string(), z.unknown()).parse(envConfig ? JSON.parse(envConfig) : {});
  const fallback = SchedulerConfigSchema.parse(env);
  const setting = (key: BenchmarkSchedulerSettingKey): BenchmarkSchedulerSetting => {
    const override = overrides[key];
    return {
      effective: override ?? fallback[key],
      source: override !== null ? 'admin' : key in env ? 'env' : 'default',
      override,
      fallback: fallback[key],
    };
  };
  const settings = {
    slots: setting('slots'),
    modelConcurrency: setting('modelConcurrency'),
  };
  return {
    config: {
      ...fallback,
      slots: settings.slots.effective,
      modelConcurrency: settings.modelConcurrency.effective,
    },
    settings,
  };
}

type StoredSchedulerOverrides = {
  overrides: BenchmarkSchedulerOverrides;
  updatedAt: string | null;
  updatedBy: string | null;
};

type SchedulerSettingsRow = {
  slots: unknown;
  model_concurrency: unknown;
  updated_at: string;
  updated_by: string | null;
};

// A stored limit above a since-lowered container budget is ignored, not enforced.
function storedLimit(value: unknown): number | null {
  const parsed = BenchmarkSchedulerLimitSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function getSchedulerOverrides(db: D1Database): Promise<StoredSchedulerOverrides> {
  const row = await db
    .prepare(`
    SELECT slots, model_concurrency, updated_at, updated_by
    FROM scheduler_settings WHERE id = 1
  `)
    .first<SchedulerSettingsRow>();
  return {
    overrides: {
      slots: storedLimit(row?.slots),
      modelConcurrency: storedLimit(row?.model_concurrency),
    },
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by ?? null,
  };
}

export const SCHEDULER_SETTINGS_CACHE_TTL_MS = 10_000;
export const SCHEDULER_SETTINGS_CACHE_MAX_ENTRIES = 32;
type SchedulerSettingsCacheEntry = {
  value: StoredSchedulerOverrides;
  expiresAt: number;
};
const schedulerSettingsCache = new Map<D1Database, SchedulerSettingsCacheEntry>();
let schedulerSettingsCacheGeneration = 0;

/** Drops cached scheduler settings for one binding, or all bindings when omitted. */
export function invalidateSchedulerOverridesCache(db?: D1Database): void {
  schedulerSettingsCacheGeneration += 1;
  if (db) schedulerSettingsCache.delete(db);
  else schedulerSettingsCache.clear();
}

export async function getCachedSchedulerOverrides(
  db: D1Database
): Promise<StoredSchedulerOverrides> {
  const cached = schedulerSettingsCache.get(db);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.value;
    schedulerSettingsCache.delete(db);
  }
  const generation = schedulerSettingsCacheGeneration;
  const value = await getSchedulerOverrides(db);
  if (generation === schedulerSettingsCacheGeneration) {
    if (
      !schedulerSettingsCache.has(db) &&
      schedulerSettingsCache.size >= SCHEDULER_SETTINGS_CACHE_MAX_ENTRIES
    ) {
      const oldest = schedulerSettingsCache.keys().next().value;
      if (oldest !== undefined) schedulerSettingsCache.delete(oldest);
    }
    schedulerSettingsCache.set(db, {
      value,
      expiresAt: Date.now() + SCHEDULER_SETTINGS_CACHE_TTL_MS,
    });
  }
  return value;
}

export async function saveSchedulerOverrides(
  db: D1Database,
  overrides: BenchmarkSchedulerOverrides,
  updatedBy: string | null
): Promise<StoredSchedulerOverrides> {
  const updatedAt = new Date().toISOString();
  await db
    .prepare(`
    INSERT INTO scheduler_settings (id, slots, model_concurrency, updated_at, updated_by)
    VALUES (1, ?1, ?2, ?3, ?4)
    ON CONFLICT (id) DO UPDATE SET slots = ?1, model_concurrency = ?2, updated_at = ?3,
      updated_by = ?4
  `)
    .bind(overrides.slots, overrides.modelConcurrency, updatedAt, updatedBy)
    .run();
  invalidateSchedulerOverridesCache(db);
  return { overrides, updatedAt, updatedBy };
}

export const SCHEDULER_ACTIVE_LEASE_MS = 20 * 60_000;
export const SCHEDULER_QUEUE_LEASE_MS = 30 * 60_000;
/**
 * Automatic attempts one block of a USER pool may use: exactly one model call. A user pool
 * never re-runs an errored block on its own — not through a deferral, not through a lease
 * reclaim, and not through a redelivered queue message — so an errored user block waits for
 * the manual "Requeue retryable" CTA. Waits that made no model call return this attempt
 * ({@link deferNoModelCallChunk}), so a lost claim or a launch-fence refusal does not burn it.
 */
export const SCHEDULER_MAX_USER_ATTEMPTS = 1;
/**
 * Automatic re-attempts one block may use when nothing reached the model — a lease loss, a
 * crash, an attached generation, an unreachable gateway, a refused launch, or a container that
 * could not be reached. Both purposes share it, and it is deliberately separate from the
 * attempt cap: none of these spends a billed attempt.
 *
 * A lease loss leaves no invocation to say what it spent, so this counter is the bound that
 * keeps a block from looping; the paid ledger fence (`getPaidCaseStartedAt` raising
 * `AmbiguousBenchmarkExecutionError`) is what stops a second billed call. Three rides out a
 * deploy or a container restart; a fourth fails the block into the manual requeue.
 */
export const SCHEDULER_MAX_NO_MODEL_REATTEMPTS = 3;
/**
 * Automatic attempts one block of a PLATFORM pool may use: the first run plus one
 * automatic retry, counted on the chunk's own `attempts` across every automatic path
 * (chunk deferral, lease reclaim and the in-process empty-output retry). Once both are
 * spent the block fails into the ordinary failure path, and only the manual
 * "Requeue retryable" CTA admits it again.
 */
export const SCHEDULER_MAX_PLATFORM_ATTEMPTS = 2;
/**
 * Rows per page when a changed paid-request plan makes the initializer read the run's
 * materialized chunks.
 *
 * The widest real plan is 68 pairs x 597 cases x 3 reps = 121,788 blocks, one case per chunk.
 * Measured against the repo's own identifiers — the 75-character longest decider case id, a
 * 41-character catalog model, variant `high`, a UUID-shaped paid run id, chunk index 121787 —
 * one serialized `(id, model, variant, rep, case_ids)` row is 292 bytes, so one statement
 * would return ~35.6 MB (average-width cases: ~31 MB). D1 caps a query result at 50 MB, the
 * Worker at 128 MB, and the whole request at 30 s, so a single read would sit at 71% of the
 * result cap with ~121k parsed strings live in the isolate. Keyset paging bounds each
 * statement to 1,000 rows (~292 KB) and ~122 queries; the case set it builds still holds every
 * materialized case id and chunk id for the pass, which is the smaller of the two costs and
 * the one the guard needs.
 */
export const SCHEDULER_MATERIALIZED_PAGE_SIZE = 1_000;

/** True for a chunk of a user pool's run; every other chunk belongs to a platform pool. */
function chunkIsUserSql(alias: string): string {
  return `EXISTS (
  SELECT 1 FROM benchmark_runs AS run
  WHERE run.id = ${alias}.run_id AND run.purpose = 'user')`;
}

/**
 * The automatic attempt cap of a block, in SQL, for the statements that decide a chunk's
 * fate from its own row. Reading the cap from the owning run's purpose keeps every automatic
 * path in one policy without a second column: `attempts` is the block's single persistent
 * counter.
 */
function chunkAttemptCapSql(alias: string): string {
  return `(CASE WHEN ${chunkIsUserSql(alias)} THEN ${SCHEDULER_MAX_USER_ATTEMPTS} ELSE ${SCHEDULER_MAX_PLATFORM_ATTEMPTS} END)`;
}

/**
 * Chunk-level dispatch eligibility: pending, available now, and below its attempt cap
 * checked in SQL so an unavailable or exhausted earlier chunk cannot hide a later runnable
 * chunk of the same lane. Every other predicate is lane-level (see
 * {@link laneStateEligibleSql}): SQLite cannot seek past a condition identical for every
 * chunk of a lane, model or run, so embedding those here would turn each lane seek into a
 * scan of the ineligible lane's whole pending backlog.
 */
function laneChunkEligibleSql(alias: string, nowParam: string): string {
  return `${alias}.status = 'pending'
      AND ${alias}.available_at <= ${nowParam}
      AND ${alias}.attempts < ${chunkAttemptCapSql(alias)}`;
}

/**
 * Lane-level dispatch eligibility: the lane has not dead-lettered, its model is not under
 * a cooldown, and the owning run is running, admitted at the paid cutover, and scheduler
 * initialized. Applied once per lane row outside the per-chunk seeks.
 */
function laneStateEligibleSql(alias: string, runAlias: string, nowParam: string): string {
  return `NOT EXISTS (
        SELECT 1 FROM run_lane_failures AS failure
        WHERE failure.run_id = ${alias}.run_id AND failure.model = ${alias}.model
          AND failure.variant = ${alias}.variant AND failure.rep = ${alias}.rep)
      AND NOT EXISTS (
        SELECT 1 FROM scheduler_cooldowns AS cooldown
        WHERE cooldown.scope = 'model' AND cooldown.key = ${alias}.model
          AND cooldown.until > ${nowParam})
      AND ${runAlias}.status = 'running'
      AND ${runAlias}.admission_marker IS NOT NULL
      AND (SELECT cutover_at FROM benchmark_cutover WHERE id = 1) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM scheduler_runs WHERE scheduler_runs.run_id = ${runAlias}.id)`;
}

/**
 * A provider throttle is not a chunk failure, so it refunds the claim's attempt and
 * counts here instead. With 15–300 second backoff, the budget gives a throttled chunk
 * about an hour before it falls back to ordinary attempts and can fail its lane.
 */
export const SCHEDULER_MAX_THROTTLE_DEFERRALS = 16;
/**
 * A catalog load failure is global, not the chunk's, so it refunds the attempt and counts
 * here. Its own budget (about 1.7 hours of backoff) still ends a catalog outage that never
 * clears: the chunk then falls back to ordinary attempts and can fail its lane.
 */
export const SCHEDULER_MAX_CATALOG_DEFERRALS = 24;
export const SCHEDULER_DISPATCH_LEASE_MS = 20_000;
export const SCHEDULER_INIT_BUDGET_MS = 20_000;
export const SCHEDULER_INIT_LEASE_MS = 2 * 60_000;
const SCHEDULER_DISPATCH_ROUNDS = 8;
const SCHEDULER_DISPATCH_ROUND_LIMIT = 64;
const SCHEDULER_CLAIM_BATCH = 50;
export const SCHEDULER_MATERIALIZE_BATCH = 250;

export type SchedulerClaim = {
  id: string;
  run_id: string;
  model: string;
  variant: string;
  rep: number;
  chunk: number;
  case_ids: string;
  slot: number;
  token: string;
  attempts: number;
  throttle_deferrals: number;
  catalog_deferrals: number;
  lease_reclaims: number;
};

type SchedulerLaneHead = {
  run_id: string;
  model: string;
  variant: string;
  rep: number;
  chunk: number;
  id: string;
  available_at: number;
  share: string;
  started_at: string;
};

type SchedulerLiveChunk = {
  model: string;
  slot: number | null;
  share: string;
};

export async function hasScheduledChunks(db: D1Database, runId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 FROM scheduler_chunks WHERE run_id = ? LIMIT 1')
    .bind(runId)
    .first();
  return row !== null;
}

/**
 * Records an already-settled run as scheduler-initialized, so the settled-run sweep keeps
 * retrying its finalization. Used when a ready publication was deferred and the run has no
 * marker yet: without it, dispatch would have to materialize the run (writing the marker)
 * before the sweep could see it. The insert refuses while any chunk is unsettled, so it only
 * marks a run whose scheduled work is already accounted for.
 */
export async function markSettledRunInitialized(db: D1Database, runId: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO scheduler_runs (run_id)
      SELECT ?1
      WHERE NOT EXISTS (
        SELECT 1 FROM scheduler_chunks AS chunk
        WHERE chunk.run_id = ?1 AND ${SCHEDULER_UNSETTLED_CHUNK_PREDICATE}
      )
      ON CONFLICT DO NOTHING`
    )
    .bind(runId)
    .run();
}

/** Rows each lane of a run already holds; exported for the query-plan regression test. */
export const SCHEDULER_MATERIALIZED_LANES_SQL = `
  SELECT model, variant, rep, COUNT(*) AS written, MAX(chunk) AS last
  FROM scheduler_chunks WHERE run_id = ? GROUP BY model, variant, rep
`;

/**
 * Inserts one chunk, already completed when every one of its cases has a result, so
 * a run never re-measures carried-over cases. Each case is a `case_results` primary
 * key probe, so the cost is bounded by the chunk rather than the run or its results.
 *
 * The write is guarded on the run still being `running`: a non-running run's status
 * expression yields NULL, and `INSERT OR IGNORE` discards the NOT NULL violation, so a
 * run that leaves `running` inside the batch never receives a chunk. This keeps the
 * VALUES form, whose statement preparation is cheaper than `INSERT ... SELECT`.
 */
export const SCHEDULER_INSERT_CHUNK_SQL = `
  INSERT OR IGNORE INTO scheduler_chunks (id, run_id, model, variant, providers, rep, chunk, case_ids, status)
  VALUES (?1, ?2, ?3, ?4, '[]', ?5, ?6, ?7, CASE WHEN (
    SELECT status FROM benchmark_runs WHERE id = ?2
  ) = 'running' THEN CASE WHEN EXISTS (
    SELECT 1 FROM json_each(?7) AS expected WHERE NOT EXISTS (
      SELECT 1 FROM case_results WHERE run_id = ?2 AND model = ?3 AND variant = ?4
        AND rep = ?5 AND case_id = expected.value
    )
  ) THEN 'pending' ELSE 'completed' END END)
`;

/**
 * Materializes a run's chunks for at most {@link SCHEDULER_INIT_BUDGET_MS} and reports
 * whether the run is initialized. Every batch commits on its own, so a later pass
 * resumes after each lane's written prefix instead of rewriting the run. The
 * `scheduler_runs` marker commits with the last batch, once every chunk exists.
 *
 * `laneCaseIds` narrows a lane to the exact slots it must measure (a paid request after
 * reuse). Lanes it does not name are skipped: the run does not wait on cases nobody
 * admitted. Without it every lane measures the full `caseIds` list.
 */
export async function scheduleRunChunks(
  db: D1Database,
  run: {
    runId: string;
    entries: readonly { model: string; variant: string | null }[];
    repetitions: number;
    caseIds: readonly string[];
    chunkSize: number;
    laneCaseIds?: ReadonlyMap<string, readonly string[]>;
  }
): Promise<boolean> {
  const deadline = Date.now() + SCHEDULER_INIT_BUDGET_MS;
  const setupStatements: D1PreparedStatement[] = [
    db.prepare('SELECT run_id FROM scheduler_runs WHERE run_id = ?').bind(run.runId),
    db.prepare(SCHEDULER_MATERIALIZED_LANES_SQL).bind(run.runId),
    ...(run.laneCaseIds
      ? [db.prepare('SELECT plan_fingerprint FROM benchmark_runs WHERE id = ?').bind(run.runId)]
      : []),
  ];
  const setupResults = await db.batch(setupStatements);
  const initialized = (
    (setupResults[0] as D1Result<{ run_id: string }> | undefined)?.results ?? []
  )[0];
  if (initialized) return true;
  const lanes = (setupResults[1] as
    | D1Result<{ model: string; variant: string; rep: number; written: number; last: number }>
    | undefined) ?? { results: [] };
  // Batches commit in chunk order, so a lane's rows are the prefix 0..written-1;
  // a lane of any other shape is rewritten from its first chunk.
  const resumeAt = new Map(
    lanes.results.map(lane => [
      JSON.stringify([lane.model, lane.variant, lane.rep]),
      lane.written === lane.last + 1 ? lane.written : 0,
    ])
  );
  const statements: D1PreparedStatement[] = [];
  // The manager's block is `(model, effort, rep, case)`. A chunk's id is its position in the
  // lane and a user lane's cases come from a paid-request plan that can reorder between
  // passes, so position is not a block identity: a case must never land in a second row with
  // its attempt counters back at 0. The guard that enforces it costs one read of the run's
  // chunk rows, so it is gated on a plan fingerprint stored on the run:
  //
  // - unchanged plan: the rows written so far are the plan's prefix, so the prefix cursor
  //   alone is correct and nothing is read;
  // - changed plan (or none recorded yet): the plan can have moved cases, so every row is
  //   read once, and its cases are skipped where they already sit.
  //
  // A pass therefore reads rows at most once per plan version. A lane of `n` cases takes
  // `ceil(n / chunkSize)` rows per pass, so a run of `S` slots takes `O(S)` passes at
  // `O(S)` rows each in the worst case — but only the passes after a re-plan pay the full
  // read; every other pass pays only its own prefix scan.
  const planFingerprint = run.laneCaseIds
    ? await sha256Hex(
        JSON.stringify(
          // Every (entry, rep, case list) in order, with an empty lane as its own marker: a
          // lane the plan left out must hash differently from one it later fills. Returning
          // early for an empty lane would drop the later repetitions of the same entry from
          // the hash, so a changed plan for those repetitions would look unchanged.
          run.entries.flatMap(entry => {
            const variant = entry.variant ?? '';
            return Array.from({ length: run.repetitions }, (_, rep) => [
              entry.model,
              variant,
              rep,
              run.laneCaseIds?.get(JSON.stringify([entry.model, variant, rep])) ?? [],
            ]);
          })
        )
      )
    : null;
  // Only a plan-driven run has a fingerprint to compare (the column is written only for one),
  // so a platform pass omits it from the setup batch above.
  const recordedFingerprint = planFingerprint
    ? (
        (setupResults[2] as D1Result<{ plan_fingerprint: string | null }> | undefined)?.results ??
        []
      )[0]
    : undefined;
  const planChanged =
    planFingerprint !== null && recordedFingerprint?.plan_fingerprint !== planFingerprint;
  const materialized = new Map<string, Set<string>>();
  const takenIds = new Set<string>();
  if (planChanged) {
    // Keyset pages, so the peak stays one page of rows in memory instead of every row the
    // run has written. Each row is read exactly once: the total stays S for the widest plan
    // (~121.8k rows), at ~122 queries for 1,000-row pages rather than one 15 MB result.
    type MaterializedRow = {
      id: string;
      model: string;
      variant: string;
      rep: number;
      case_ids: string;
    };
    let cursor: string | null = null;
    for (;;) {
      const page: D1Result<MaterializedRow> =
        cursor === null
          ? await db
              .prepare(
                `SELECT id, model, variant, rep, case_ids FROM scheduler_chunks
                WHERE run_id = ? ORDER BY id LIMIT ${SCHEDULER_MATERIALIZED_PAGE_SIZE}`
              )
              .bind(run.runId)
              .all<MaterializedRow>()
          : await db
              .prepare(
                `SELECT id, model, variant, rep, case_ids FROM scheduler_chunks
                WHERE run_id = ? AND id > ? ORDER BY id LIMIT ${SCHEDULER_MATERIALIZED_PAGE_SIZE}`
              )
              .bind(run.runId, cursor)
              .all<MaterializedRow>();
      for (const row of page.results) {
        takenIds.add(row.id);
        const laneKey = JSON.stringify([row.model, row.variant, row.rep]);
        const cases = materialized.get(laneKey) ?? new Set<string>();
        for (const caseId of JSON.parse(row.case_ids) as string[]) cases.add(caseId);
        materialized.set(laneKey, cases);
      }
      const last: MaterializedRow | undefined = page.results.at(-1);
      if (page.results.length < SCHEDULER_MATERIALIZED_PAGE_SIZE || last === undefined) break;
      cursor = last.id;
    }
  }
  // A first plan on a run with no rows yet writes in lane order, so its partial batch is a
  // prefix that can resume without a rescan. A run upgraded from an old worker may already
  // hold partial rows with no recorded version; those are not proof of a prefix this build
  // wrote, so they keep the rescan until the plan completes. A re-plan relocates cases past
  // the rows already written and clears the old version with its first batch, so neither an
  // interrupted re-plan nor a revert to the previous plan can trust a moved position.
  const existingChunkCount = lanes.results.reduce((total, lane) => total + lane.written, 0);
  const recordedPlanFingerprint = recordedFingerprint?.plan_fingerprint ?? null;
  const persistFingerprintEarly =
    planChanged && recordedPlanFingerprint === null && existingChunkCount === 0;
  const isReplan =
    planFingerprint !== null &&
    recordedPlanFingerprint !== null &&
    recordedPlanFingerprint !== planFingerprint;
  let fingerprintPersisted = !planChanged;
  let fingerprintInvalidated = false;
  const statusStatement = db.prepare('SELECT status FROM benchmark_runs WHERE id = ?');
  const insertChunkStatement = db.prepare(SCHEDULER_INSERT_CHUNK_SQL);
  const writeBatch = async (final: boolean): Promise<boolean> => {
    // A first plan's version commits with the first batch that writes rows, so a pass that
    // stops at its deadline resumes from its lane prefixes instead of re-reading every row.
    // A re-plan clears the old version before its relocated rows and records the new one only
    // when its scan completes.
    const invalidateFingerprint = isReplan && !final && !fingerprintInvalidated;
    const persistFingerprint =
      planChanged && !fingerprintPersisted && (final || persistFingerprintEarly);
    // The status read rides in the same D1 batch as the writes, and every write guards on it,
    // so a run that leaves `running` between passes cannot receive chunks, fingerprint
    // updates, or an initialization marker.
    const results = await db.batch([
      statusStatement.bind(run.runId),
      ...(invalidateFingerprint
        ? [
            db
              .prepare(
                "UPDATE benchmark_runs SET plan_fingerprint = NULL WHERE id = ? AND status = 'running'"
              )
              .bind(run.runId),
          ]
        : []),
      ...(persistFingerprint
        ? [
            db
              .prepare(
                "UPDATE benchmark_runs SET plan_fingerprint = ? WHERE id = ? AND status = 'running'"
              )
              .bind(planFingerprint, run.runId),
          ]
        : []),
      ...statements,
      ...(final
        ? [
            db
              .prepare(
                `INSERT INTO scheduler_runs (run_id)
                SELECT id FROM benchmark_runs WHERE id = ? AND status = 'running'
                ON CONFLICT DO NOTHING`
              )
              .bind(run.runId),
          ]
        : []),
    ]);
    const statusResult = results[0] as { results: { status?: string }[] } | undefined;
    const status = statusResult?.results[0]?.status;
    statements.length = 0;
    if (status !== 'running') return false;
    if (invalidateFingerprint) fingerprintInvalidated = true;
    if (persistFingerprint) fingerprintPersisted = true;
    return true;
  };
  for (const entry of run.entries) {
    const variant = entry.variant ?? '';
    for (let rep = 0; rep < run.repetitions; rep++) {
      const laneKey = JSON.stringify([entry.model, variant, rep]);
      const laneCaseIds = run.laneCaseIds ? run.laneCaseIds.get(laneKey) : run.caseIds;
      if (!laneCaseIds || laneCaseIds.length === 0) continue;
      const chunks = Math.ceil(laneCaseIds.length / run.chunkSize);
      // Without a plan change the prefix cursor alone places every chunk, so no row id can
      // collide and the taken-id set stays empty. With one, ids are built from this prefix
      // once per lane instead of serializing the whole block per chunk.
      const laneScheduled = planChanged ? materialized.get(laneKey) : undefined;
      const laneIdPrefix =
        JSON.stringify([run.runId, entry.model, variant, rep]).slice(0, -1) + ',';
      // The resume prefix is exact while the lane's cases have not moved: for a catalog lane
      // `caseIds` is the immutable ordered list, and for a plan-driven lane the fingerprint
      // above says whether the plan is the one the rows were written from. Only a changed
      // plan rescans, and the case guard then skips what is already scheduled.
      const start = planChanged ? 0 : (resumeAt.get(laneKey) ?? 0);
      // Chunk ids are positions. A residual chunk (some of its cases already scheduled) is
      // written with only its new cases, and only onto an id no row holds: the plan's own
      // last index and up are free for a non-empty plan, and a collision moves it on.
      let nextFree = chunks;
      for (let chunk = start; chunk < chunks; chunk++) {
        let newCases: readonly string[] | undefined;
        let caseIds: string;
        if (run.chunkSize === 1 && !laneScheduled) {
          caseIds = `[${JSON.stringify(laneCaseIds[chunk])}]`;
        } else {
          const offset = chunk * run.chunkSize;
          const laneCases = laneCaseIds.slice(offset, offset + run.chunkSize);
          // A case that already has a row keeps it: its attempts, its deferral budgets and its
          // terminal status are the block's budget. Only the cases without a row are written,
          // so an existing case never lands in a second row and a new case beside one is never
          // dropped. Nothing is left to write when every case is already scheduled.
          newCases = laneScheduled
            ? laneCases.filter(caseId => !laneScheduled.has(caseId))
            : laneCases;
          if (newCases.length === 0) continue;
          caseIds = JSON.stringify(newCases);
        }
        if (statements.length >= SCHEDULER_MATERIALIZE_BATCH) {
          if (!(await writeBatch(false)) || Date.now() >= deadline) return false;
        }
        let position = chunk;
        let chunkId = `${laneIdPrefix}${position}]`;
        if (laneScheduled && takenIds.has(chunkId)) {
          while (takenIds.has(`${laneIdPrefix}${nextFree}]`)) nextFree += 1;
          position = nextFree;
          chunkId = `${laneIdPrefix}${position}]`;
        }
        if (laneScheduled) {
          takenIds.add(chunkId);
          if (newCases) for (const caseId of newCases) laneScheduled.add(caseId);
        }
        statements.push(
          insertChunkStatement.bind(
            chunkId,
            run.runId,
            entry.model,
            variant,
            rep,
            position,
            caseIds
          )
        );
      }
    }
  }
  // A narrowed run with no lane at all has nothing to infer — every slot is already
  // measured and was copied in by reuse. It still initializes (marker only, no chunks) so
  // dispatch finalizes it: that is how a fully reused paid request readies its pairs and
  // assembles the pool's table without calling a provider.
  return writeBatch(true);
}

/** Live reservations read by one dispatch pass; bounded by the slot budget. */
export const SCHEDULER_LIVE_SQL = `
  SELECT chunk.model, chunk.slot, run.router || '/' || run.purpose AS share
  FROM scheduler_chunks AS chunk JOIN benchmark_runs AS run ON run.id = chunk.run_id
  WHERE chunk.status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL}
`;

/**
 * One row per lane's next runnable chunk. A lane is a (run, model, variant, rep)
 * chunk chain; a lane's head is its earliest `(available_at, chunk)`, so a chunk
 * waiting out a deferral does not hold back the rest of its lane. Candidate rows
 * are the lanes of running, initialized runs whose lane has not dead-lettered.
 *
 * The walk seeks each lane through `IX_scheduler_chunks_lane` instead of ordering
 * all candidates: `c3` continues in the same lane, and `c2`/`c1`/`c0` are the next
 * lane of the same run at increasing scope. Those branches are disjoint and
 * already in index order, so the first non-null one is the next lane. Cost is one
 * seek per lane, independent of the backlog size: the seeks evaluate only the
 * per-chunk predicates (availability and attempt cap), and the lane/run/model
 * predicates filter the streamed lane rows once.
 */
export const SCHEDULER_LANE_HEADS_SQL = `
  WITH RECURSIVE lane(run_id, model, variant, rep, chunk, id, available_at) AS (
    SELECT * FROM (
      SELECT c.run_id, c.model, c.variant, c.rep, c.chunk, c.id, c.available_at
      FROM scheduler_chunks AS c INDEXED BY IX_scheduler_chunks_lane
      WHERE ${laneChunkEligibleSql('c', '?1')}
      ORDER BY c.run_id, c.model, c.variant, c.rep, c.available_at, c.chunk
      LIMIT 1
    )
    UNION ALL
    SELECT c.run_id, c.model, c.variant, c.rep, c.chunk, c.id, c.available_at
    FROM lane JOIN scheduler_chunks AS c ON c.rowid = COALESCE(
      (SELECT c3.rowid FROM scheduler_chunks AS c3
        WHERE ${laneChunkEligibleSql('c3', '?1')}
          AND c3.run_id = lane.run_id AND c3.model = lane.model
          AND c3.variant = lane.variant AND c3.rep > lane.rep
        ORDER BY c3.rep, c3.available_at, c3.chunk LIMIT 1),
      (SELECT c2.rowid FROM scheduler_chunks AS c2
        WHERE ${laneChunkEligibleSql('c2', '?1')}
          AND c2.run_id = lane.run_id AND c2.model = lane.model
          AND c2.variant > lane.variant
        ORDER BY c2.variant, c2.rep, c2.available_at, c2.chunk LIMIT 1),
      (SELECT c1.rowid FROM scheduler_chunks AS c1
        WHERE ${laneChunkEligibleSql('c1', '?1')}
          AND c1.run_id = lane.run_id AND c1.model > lane.model
        ORDER BY c1.model, c1.variant, c1.rep, c1.available_at, c1.chunk LIMIT 1),
      (SELECT c0.rowid FROM scheduler_chunks AS c0
        WHERE ${laneChunkEligibleSql('c0', '?1')}
          AND c0.run_id > lane.run_id
        ORDER BY c0.run_id, c0.model, c0.variant, c0.rep, c0.available_at, c0.chunk LIMIT 1))
  )
  SELECT lane.run_id, lane.model, lane.variant, lane.rep, lane.chunk, lane.id, lane.available_at,
    run.router || '/' || run.purpose AS share, run.started_at
  FROM lane JOIN benchmark_runs AS run ON run.id = lane.run_id
  WHERE ${laneStateEligibleSql('lane', 'run', '?1')}
`;

/**
 * Bounded follow-up candidates for lanes whose head was selected in the first dispatch
 * round. Each cursor is the consumed head `(run, model, variant, rep, available_at, chunk)`;
 * the recursive walk follows that lane's index in `(available_at, chunk)` order, stopping
 * after at most `?3` candidates per lane. Result rows are therefore bounded by the picked
 * lanes (at most the slot budget) times the round cap, not by the depth of any lane.
 */
export const SCHEDULER_LANE_CANDIDATES_SQL = `
  WITH RECURSIVE
  lane_cursor(run_id, model, variant, rep, available_at, chunk) AS MATERIALIZED (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
      CAST(json_extract(value, '$[3]') AS INTEGER),
      CAST(json_extract(value, '$[4]') AS INTEGER),
      CAST(json_extract(value, '$[5]') AS INTEGER)
    FROM json_each(?1)
  ),
  candidate(run_id, model, variant, rep, chunk, id, available_at, depth) AS (
    SELECT c.run_id, c.model, c.variant, c.rep, c.chunk, c.id, c.available_at, 1
    FROM lane_cursor AS cursor
    JOIN scheduler_chunks AS c ON c.rowid = (
      SELECT c0.rowid FROM scheduler_chunks AS c0
      WHERE ${laneChunkEligibleSql('c0', '?2')}
        AND c0.run_id = cursor.run_id AND c0.model = cursor.model
        AND c0.variant = cursor.variant AND c0.rep = cursor.rep
        AND (c0.available_at > cursor.available_at
          OR (c0.available_at = cursor.available_at AND c0.chunk > cursor.chunk))
      ORDER BY c0.available_at, c0.chunk LIMIT 1)
    UNION ALL
    SELECT c.run_id, c.model, c.variant, c.rep, c.chunk, c.id, c.available_at, candidate.depth + 1
    FROM candidate
    JOIN scheduler_chunks AS c ON c.rowid = (
      SELECT c1.rowid FROM scheduler_chunks AS c1
      WHERE ${laneChunkEligibleSql('c1', '?2')}
        AND c1.run_id = candidate.run_id AND c1.model = candidate.model
        AND c1.variant = candidate.variant AND c1.rep = candidate.rep
        AND (c1.available_at > candidate.available_at
          OR (c1.available_at = candidate.available_at AND c1.chunk > candidate.chunk))
      ORDER BY c1.available_at, c1.chunk LIMIT 1)
    WHERE candidate.depth < ?3
  )
  SELECT candidate.run_id, candidate.model, candidate.variant, candidate.rep, candidate.chunk,
    candidate.id, candidate.available_at, run.router || '/' || run.purpose AS share, run.started_at
  FROM candidate JOIN benchmark_runs AS run ON run.id = candidate.run_id
  WHERE ${laneStateEligibleSql('candidate', 'run', '?2')}
`;

/**
 * Picks the highest-priority chunks that fit the free slots. Ordering mirrors the
 * pre-lane scheduler: least-served share first (weighted, so an idle lane's share
 * is borrowed), then the least-used model, then run start, chunk, repetition and
 * chunk id. Only slots and the per-model cap bound a claim: the gateway sends each
 * request to one upstream its aggregator picks, so the catalog's provider list
 * says nothing about which provider a chunk will load.
 */
function selectScheduledChunks(input: {
  config: SchedulerConfig;
  live: readonly SchedulerLiveChunk[];
  heads: readonly SchedulerLaneHead[];
  free: number;
}): { head: SchedulerLaneHead; slot: number }[] {
  const shareCounts = new Map<string, number>();
  const modelCounts = new Map<string, number>();
  const usedSlots = new Set<number>();
  const tally = (counts: Map<string, number>, key: string) =>
    counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const chunk of input.live) {
    tally(shareCounts, chunk.share);
    tally(modelCounts, chunk.model);
    if (chunk.slot !== null) usedSlots.add(chunk.slot);
  }
  const modelLimits: Readonly<Record<string, number>> = input.config.modelLimits;
  const shareWeights: Readonly<Record<string, number>> = input.config.shares;
  const remaining = [...input.heads];
  const better = (candidate: SchedulerLaneHead, best: SchedulerLaneHead) => {
    const shareDelta =
      (shareCounts.get(candidate.share) ?? 0) * (shareWeights[best.share] ?? 1) -
      (shareCounts.get(best.share) ?? 0) * (shareWeights[candidate.share] ?? 1);
    if (shareDelta !== 0) return shareDelta < 0;
    const modelDelta = (modelCounts.get(candidate.model) ?? 0) - (modelCounts.get(best.model) ?? 0);
    if (modelDelta !== 0) return modelDelta < 0;
    if (candidate.started_at !== best.started_at) return candidate.started_at < best.started_at;
    if (candidate.chunk !== best.chunk) return candidate.chunk < best.chunk;
    if (candidate.rep !== best.rep) return candidate.rep < best.rep;
    return candidate.id < best.id;
  };
  const selected: { head: SchedulerLaneHead; slot: number }[] = [];
  while (selected.length < input.free) {
    let best: SchedulerLaneHead | null = null;
    for (const candidate of remaining) {
      const atModelCap =
        (modelCounts.get(candidate.model) ?? 0) >=
        (modelLimits[candidate.model] ?? input.config.modelConcurrency);
      if (!atModelCap && (best === null || better(candidate, best))) best = candidate;
    }
    if (best === null) break;
    remaining.splice(remaining.indexOf(best), 1);
    let slot = 0;
    while (usedSlots.has(slot)) slot++;
    usedSlots.add(slot);
    tally(shareCounts, best.share);
    tally(modelCounts, best.model);
    selected.push({ head: best, slot });
  }
  return selected;
}

/**
 * Takes a scheduler lease row, or reports that another pass holds it. The dispatch
 * lease is not taken while a deploy's intent row is unexpired, so a deploy waiting
 * for the lease gets it once the current pass ends.
 */
async function acquireLease(
  db: D1Database,
  id: number,
  token: string,
  until: number,
  now: number
): Promise<boolean> {
  const acquired = await db
    .prepare(`
    INSERT INTO scheduler_dispatch_lock (id, token, lease_until) VALUES (?1, ?2, ?3)
    ON CONFLICT (id) DO UPDATE SET token = ?2, lease_until = ?3
    WHERE scheduler_dispatch_lock.lease_until <= ?4
      AND (?1 != ?5 OR NOT EXISTS (
        SELECT 1 FROM scheduler_dispatch_lock WHERE id = ?6 AND lease_until > ?4))
    RETURNING token
  `)
    .bind(id, token, until, now, DISPATCH_LEASE_ID, DEPLOY_INTENT_LEASE_ID)
    .first<{ token: string }>();
  return acquired !== null;
}

async function releaseLease(db: D1Database, id: number, token: string): Promise<void> {
  await db
    .prepare(
      'UPDATE scheduler_dispatch_lock SET token = NULL, lease_until = 0 WHERE id = ? AND token = ?'
    )
    .bind(id, token)
    .run();
}

/**
 * One initialization pass at a time: every dispatcher would otherwise materialize the
 * same uninitialized run concurrently and contend with claims for the database.
 */
export function acquireInitializationLease(
  db: D1Database,
  token: string,
  now: number
): Promise<boolean> {
  return acquireLease(db, INITIALIZATION_LEASE_ID, token, now + SCHEDULER_INIT_LEASE_MS, now);
}

export function releaseInitializationLease(db: D1Database, token: string): Promise<void> {
  return releaseLease(db, INITIALIZATION_LEASE_ID, token);
}

/** Take the dispatch lock at the start of a pass so concurrent dispatchers coalesce. */
export function acquireDispatchLease(db: D1Database, token: string, now: number): Promise<boolean> {
  return acquireLease(db, DISPATCH_LEASE_ID, token, now + SCHEDULER_DISPATCH_LEASE_MS, now);
}

export function releaseDispatchLease(db: D1Database, token: string): Promise<void> {
  return releaseLease(db, DISPATCH_LEASE_ID, token);
}

/**
 * Extends the dispatch lease while this token still owns it. A pass whose recovery and
 * settlement work outlived its original lease renews immediately before claiming, so a
 * second dispatcher cannot take the lock and run the same work concurrently. Renewal is
 * refused while a deploy's intent row is unexpired, so a long pass yields row 1 at its
 * lease expiry instead of delaying the deploy beyond its lock wait.
 */
export async function renewDispatchLease(
  db: D1Database,
  token: string,
  now: number
): Promise<boolean> {
  const renewed = await db
    .prepare(`
    UPDATE scheduler_dispatch_lock SET lease_until = ?3
    WHERE id = ?1 AND token = ?2
      AND NOT EXISTS (
        SELECT 1 FROM scheduler_dispatch_lock WHERE id = ?4 AND lease_until > ?5)
    RETURNING token
  `)
    .bind(DISPATCH_LEASE_ID, token, now + SCHEDULER_DISPATCH_LEASE_MS, DEPLOY_INTENT_LEASE_ID, now)
    .first<{ token: string }>();
  return renewed !== null;
}

/**
 * Claims up to the free slot budget in one pass, holding the dispatch lease while
 * it reads live occupancy, so slot and model caps are applied to a
 * stable snapshot. A dispatcher that finds the lease held returns no claims
 * immediately: the holding pass has already read that wake's completions, and the
 * per-minute cron retries if the lease expired without a release. A caller that
 * already holds the dispatch lease renews it here before claiming, so a long pass
 * cannot claim under an expired or stolen lease.
 */
export async function claimScheduledChunks(
  db: D1Database,
  config: SchedulerConfig,
  now: number,
  token: string,
  options: { leaseHeld?: boolean; state?: { activeSlots: number } } = {}
): Promise<SchedulerClaim[]> {
  if (options.leaseHeld) {
    if (!(await renewDispatchLease(db, token, now))) return [];
  } else if (!(await acquireDispatchLease(db, token, now))) {
    return [];
  }
  // One round claims at most one chunk per lane. A model's own concurrency cap
  // bounds how many chunks of a lane can run at once, so that cap also bounds the
  // rounds needed to fill the budget when few lanes have pending work.
  const rounds = Math.min(
    SCHEDULER_DISPATCH_ROUND_LIMIT,
    Math.max(
      SCHEDULER_DISPATCH_ROUNDS,
      config.modelConcurrency,
      ...Object.values(config.modelLimits)
    )
  );
  const claims: SchedulerClaim[] = [];
  const claimStatement = db.prepare(`
    UPDATE scheduler_chunks SET status = 'queued', token = ?1, slot = ?2,
      lease_until = ?3, attempts = attempts + 1
    WHERE id = ?4 AND status = 'pending'
      AND attempts < ${chunkAttemptCapSql('scheduler_chunks')}
      AND EXISTS (SELECT 1 FROM scheduler_dispatch_lock WHERE id = ${DISPATCH_LEASE_ID} AND token = ?1)
    RETURNING *
  `);
  const laneKeyOf = (head: Pick<SchedulerLaneHead, 'run_id' | 'model' | 'variant' | 'rep'>) =>
    JSON.stringify([head.run_id, head.model, head.variant, head.rep]);
  try {
    const live = await db.prepare(SCHEDULER_LIVE_SQL).all<SchedulerLiveChunk>();
    const liveChunks: SchedulerLiveChunk[] = [...live.results];
    let remaining = config.slots - liveChunks.length;
    if (options.state) options.state.activeSlots = liveChunks.length;
    if (remaining > 0) {
      const catalogCooldown = await db
        .prepare("SELECT 1 FROM scheduler_cooldowns WHERE scope = 'catalog' AND until > ? LIMIT 1")
        .bind(now)
        .first();
      const catalogCooled = catalogCooldown !== null;
      // A failed conditional update leaves its slot free for work the plan could not see
      // before the batch ran. Retry with fresh lane heads only when a planned claim did not
      // transition; a clean pass has already simulated every round it is allowed to claim.
      for (let attempt = 0; attempt < rounds && remaining > 0 && !catalogCooled; attempt++) {
        const heads = await db.prepare(SCHEDULER_LANE_HEADS_SQL).bind(now).all<SchedulerLaneHead>();
        if (heads.results.length === 0) break;
        type DispatchLane = {
          key: string;
          candidates: SchedulerLaneHead[];
          index: number;
        };
        const lanes = new Map<string, DispatchLane>();
        for (const head of heads.results) {
          const key = laneKeyOf(head);
          lanes.set(key, { key, candidates: [head], index: 0 });
        }
        const planned: { head: SchedulerLaneHead; slot: number }[] = [];
        const virtualLive: SchedulerLiveChunk[] = [...liveChunks];
        const capacity = remaining;
        let expanded = false;
        for (let round = 0; round < rounds && planned.length < capacity; round++) {
          const active: SchedulerLaneHead[] = [];
          for (const lane of lanes.values()) {
            const candidate = lane.candidates[lane.index];
            if (candidate) active.push(candidate);
          }
          if (active.length === 0) break;
          const selection = selectScheduledChunks({
            config,
            live: virtualLive,
            heads: active,
            free: capacity - planned.length,
          });
          if (selection.length === 0) break;
          const consumed: SchedulerLaneHead[] = [];
          for (const picked of selection) {
            const lane = lanes.get(laneKeyOf(picked.head));
            if (!lane) continue;
            lane.index += 1;
            consumed.push(picked.head);
            planned.push(picked);
            virtualLive.push({
              model: picked.head.model,
              slot: picked.slot,
              share: picked.head.share,
            });
          }
          if (planned.length >= capacity || expanded) continue;
          expanded = true;
          // Only lanes selected in the first round can be selected in later rounds: counts
          // only grow, so a lane that was at its model cap or would lose the priority order
          // cannot become runnable by advancing another lane. Fetch their bounded next
          // candidates once instead of re-walking every lane for each simulated round.
          const perLane = Math.min(rounds - 1, capacity - planned.length);
          if (perLane <= 0 || consumed.length === 0) continue;
          const cursors = consumed.map(head => [
            head.run_id,
            head.model,
            head.variant,
            head.rep,
            head.available_at,
            head.chunk,
          ]);
          const candidates = await db
            .prepare(SCHEDULER_LANE_CANDIDATES_SQL)
            .bind(JSON.stringify(cursors), now, perLane)
            .all<SchedulerLaneHead>();
          for (const row of candidates.results) {
            lanes.get(laneKeyOf(row))?.candidates.push(row);
          }
        }
        if (planned.length === 0) break;
        let claimedThisAttempt = 0;
        for (let index = 0; index < planned.length; index += SCHEDULER_CLAIM_BATCH) {
          const batch = planned.slice(index, index + SCHEDULER_CLAIM_BATCH);
          const results = await db.batch<SchedulerClaim>(
            batch.map(({ head, slot }) =>
              claimStatement.bind(token, slot, now + SCHEDULER_QUEUE_LEASE_MS, head.id)
            )
          );
          for (const [position, result] of results.entries()) {
            // Only rows this statement actually transitioned count: a chunk that changed
            // status or reached its attempt cap matches nothing and never consumes a slot.
            const { head, slot } = batch[position];
            for (const row of result.results) {
              claimedThisAttempt += 1;
              claims.push(row);
              liveChunks.push({ model: head.model, slot, share: head.share });
            }
          }
        }
        remaining -= claimedThisAttempt;
        if (options.state) options.state.activeSlots = liveChunks.length;
        if (claimedThisAttempt === 0) break;
        if (claimedThisAttempt >= planned.length) break;
      }
    }
  } finally {
    if (!options.leaseHeld) await releaseDispatchLease(db, token);
  }
  return claims;
}

/**
 * Starts a queued claim, or resumes the executing claim this token still owns when its
 * delivery is redelivered after the previous invocation was canceled. Resuming keeps
 * the running lease; the paid-execution ledger, not this transition, keeps a resumed
 * delivery from repeating inference.
 */
export async function startChunk(
  db: D1Database,
  id: string,
  token: string,
  now: number
): Promise<boolean> {
  const result = await db
    .prepare(`
    UPDATE scheduler_chunks SET status = 'active',
      lease_until = CASE status WHEN 'queued' THEN ? ELSE lease_until END
    WHERE id = ? AND token = ? AND status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL} AND lease_until > ?
      AND EXISTS (SELECT 1 FROM benchmark_runs WHERE id = scheduler_chunks.run_id AND status = 'running')
  `)
    .bind(now + SCHEDULER_ACTIVE_LEASE_MS, id, token, now)
    .run();
  return result.meta.changes > 0;
}

export async function getChunk(
  db: D1Database,
  id: string,
  token: string
): Promise<SchedulerClaim | null> {
  return db
    .prepare('SELECT * FROM scheduler_chunks WHERE id = ? AND token = ?')
    .bind(id, token)
    .first<SchedulerClaim>();
}

export async function finishChunk(db: D1Database, id: string, token: string): Promise<void> {
  await db
    .prepare(`UPDATE scheduler_chunks SET status = 'completed', slot = NULL, lease_until = 0
    WHERE id = ? AND token = ? AND status = 'active'`)
    .bind(id, token)
    .run();
}

export type ModelCooldown = string | { model: string; until?: number };

function resolveModelCooldown(
  cooldown: ModelCooldown | undefined,
  defaultUntil: number
): { model: string; until: number } | undefined {
  if (cooldown === undefined) return undefined;
  return typeof cooldown === 'string'
    ? { model: cooldown, until: defaultUntil }
    : { model: cooldown.model, until: cooldown.until ?? defaultUntil };
}

function cooldownStatement(
  db: D1Database,
  scope: 'model' | 'catalog',
  key: string,
  until: number
): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO scheduler_cooldowns (scope, key, until) VALUES (?, ?, ?)
      ON CONFLICT (scope, key) DO UPDATE SET until = MAX(until, excluded.until)`)
    .bind(scope, key, until);
}

function chunkDeferralStatement(
  db: D1Database,
  id: string,
  token: string,
  availableAt: number,
  options: { capSql?: string; extraSetSql?: string; onlyQueued?: boolean } = {}
): D1PreparedStatement {
  const statusSql = options.capSql
    ? `CASE WHEN ${options.capSql} THEN 'failed' ELSE 'pending' END`
    : `'pending'`;
  const extraSetSql = options.extraSetSql ? `${options.extraSetSql},` : '';
  const onlyQueuedFlag = options.onlyQueued ? 1 : 0;
  return db
    .prepare(`UPDATE scheduler_chunks SET
    status = ${statusSql}, ${extraSetSql}
    available_at = ?, slot = NULL, token = NULL, lease_until = 0
    WHERE id = ? AND token = ? AND status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL} AND (? = 0 OR status = 'queued')
    RETURNING status`)
    .bind(availableAt, id, token, onlyQueuedFlag);
}

/**
 * Returns a chunk to the queue, failing it instead once its block has spent every automatic
 * attempt. The budget comes from the owning run's purpose: a platform block stops after its
 * one retry, and a user block after its single billed attempt.
 *
 * It reports which of the two happened, because that decision is made against the row's
 * current `attempts` — never a claim object read before this invocation spent an attempt of
 * its own (the in-process retry).
 */
export async function deferChunk(
  db: D1Database,
  id: string,
  token: string,
  availableAt: number,
  onlyQueued = false,
  failureClass?: BenchmarkLaneFailureClass,
  modelCooldown?: ModelCooldown
): Promise<'deferred' | 'failed'> {
  return deferChunkWithCap(
    db,
    id,
    token,
    availableAt,
    onlyQueued,
    failureClass,
    'attempt',
    modelCooldown
  );
}

/**
 * Returns a chunk to the queue for a wait in which this invocation made no model call: a
 * lost claim, another executor's generation, unreachable infrastructure, or a launch-fence
 * refusal.
 *
 * The claim's attempt is given back in the same statement, because every block's budget counts
 * executions of the model only: charging a wait would fail a block that never ran, and a user
 * block has exactly one attempt to lose.
 */
export async function deferNoModelCallChunk(
  db: D1Database,
  id: string,
  token: string,
  availableAt: number,
  onlyQueued = false,
  failureClass?: BenchmarkLaneFailureClass
): Promise<'deferred' | 'failed'> {
  // The wait is counted on `lease_reclaims`, the counter that already bounds automatic
  // re-attempts for a block's lease losses. A wait that made no model call is exactly as
  // retryable as a lease loss, so it uses the same boundary: `SCHEDULER_MAX_NO_MODEL_REATTEMPTS`
  // re-attempts are allowed and the next one fails the block. Without the bound, a generation
  // attached to a lost executor or a permanently unreachable gateway would re-queue the block
  // forever at the constant backoff.
  return deferChunkWithCap(db, id, token, availableAt, onlyQueued, failureClass, 'no_model_call');
}

async function deferChunkWithCap(
  db: D1Database,
  id: string,
  token: string,
  availableAt: number,
  onlyQueued: boolean,
  failureClass: BenchmarkLaneFailureClass | undefined,
  mode: 'attempt' | 'no_model_call',
  modelCooldown?: ModelCooldown
): Promise<'deferred' | 'failed'> {
  const capSql =
    mode === 'no_model_call'
      ? `lease_reclaims + 1 > ${SCHEDULER_MAX_NO_MODEL_REATTEMPTS}`
      : `attempts >= ${chunkAttemptCapSql('scheduler_chunks')}`;
  const extraSetSql =
    mode === 'no_model_call'
      ? 'attempts = MAX(attempts - 1, 0), lease_reclaims = lease_reclaims + 1'
      : undefined;
  const onlyQueuedFlag = onlyQueued ? 1 : 0;
  const update = chunkDeferralStatement(db, id, token, availableAt, {
    capSql,
    extraSetSql,
    onlyQueued,
  });
  const cooldown = resolveModelCooldown(modelCooldown, availableAt);
  const cooldownStatements = cooldown
    ? [cooldownStatement(db, 'model', cooldown.model, cooldown.until)]
    : [];
  if (failureClass === undefined && cooldownStatements.length === 0) {
    const row = await update.first<{ status: string }>();
    return row?.status === 'failed' ? 'failed' : 'deferred';
  }
  // The cause and cooldown commit in the same batch as the terminal transition. A later writer
  // cannot then observe the failed row first and record `unknown` against it.
  const statements: D1PreparedStatement[] = [];
  if (failureClass !== undefined) {
    statements.push(
      db
        .prepare(`
        INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at, failure_class)
        SELECT run_id, model, variant, rep, chunk, 0, ?, ?
        FROM scheduler_chunks
        WHERE id = ? AND token = ? AND status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL}
          AND (? = 0 OR status = 'queued')
          AND (${capSql})
        ON CONFLICT DO NOTHING
      `)
        .bind(new Date().toISOString(), failureClass, id, token, onlyQueuedFlag)
    );
  }
  statements.push(update, ...cooldownStatements);
  const results = await db.batch<{ status: string }>(statements);
  const row = results[failureClass === undefined ? 0 : 1];
  return row?.results?.[0]?.status === 'failed' ? 'failed' : 'deferred';
}

export async function deferThrottledChunk(
  db: D1Database,
  id: string,
  token: string,
  availableAt: number,
  model?: ModelCooldown
): Promise<void> {
  const statements = [
    chunkDeferralStatement(db, id, token, availableAt, {
      extraSetSql: 'attempts = MAX(attempts - 1, 0), throttle_deferrals = throttle_deferrals + 1',
    }),
  ];
  const cooldown = resolveModelCooldown(model, availableAt);
  if (cooldown) statements.push(cooldownStatement(db, 'model', cooldown.model, cooldown.until));
  await db.batch(statements);
}

export async function deferCatalogChunk(
  db: D1Database,
  id: string,
  token: string,
  availableAt: number
): Promise<void> {
  await db.batch([
    chunkDeferralStatement(db, id, token, availableAt, {
      extraSetSql: 'attempts = MAX(attempts - 1, 0), catalog_deferrals = catalog_deferrals + 1',
    }),
    cooldownStatement(db, 'catalog', 'catalog', availableAt),
  ]);
}

/** Settle an owned chunk with its lane cause before recovery can see an unclassified failure. */
export async function failChunk(
  db: D1Database,
  id: string,
  token: string,
  failureClass: BenchmarkLaneFailureClass,
  nowIso: string = new Date().toISOString()
): Promise<boolean> {
  const [, failed] = await db.batch([
    db
      .prepare(`
        INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at, failure_class)
        SELECT run_id, model, variant, rep, chunk, 0, ?, ?
        FROM scheduler_chunks
        WHERE id = ? AND token = ? AND status = 'active'
        ON CONFLICT DO NOTHING
      `)
      .bind(nowIso, failureClass, id, token),
    db
      .prepare(`UPDATE scheduler_chunks SET status = 'failed', slot = NULL, lease_until = 0
        WHERE id = ? AND token = ? AND status = 'active'`)
      .bind(id, token),
  ]);
  return (failed?.meta.changes ?? 0) > 0;
}

/**
 * The terminal-lane statements, prepared so a caller can commit them in one batch with its
 * own writes (`failDeadLaneAndPaidLinks`, src/run.ts). Both are fenced on the caller's own
 * claim id + token being active, so a stale claim cannot fail a lane it does not own.
 */
export function failScheduledEntryStatements(
  db: D1Database,
  claim: SchedulerClaim,
  failureClass: BenchmarkProfileFailureClass,
  nowIso: string = new Date().toISOString()
): D1PreparedStatement[] {
  return [
    db
      .prepare(`
        INSERT INTO run_lane_failures (run_id, model, variant, rep, chunk, shard, failed_at, failure_class)
        SELECT run_id, model, variant, rep, MIN(chunk), 0, ?, ?
        FROM scheduler_chunks
        WHERE run_id = ? AND model = ? AND variant = ?
          AND EXISTS (
            SELECT 1 FROM scheduler_chunks AS owner
            WHERE owner.id = ? AND owner.token = ? AND owner.status = 'active'
          )
        GROUP BY run_id, model, variant, rep
        ON CONFLICT DO NOTHING
      `)
      .bind(nowIso, failureClass, claim.run_id, claim.model, claim.variant, claim.id, claim.token),
    db
      .prepare(`
        WITH owned AS MATERIALIZED (
          SELECT id FROM scheduler_chunks WHERE id = ? AND token = ? AND status = 'active'
        )
        UPDATE scheduler_chunks SET status = 'failed', slot = NULL, lease_until = 0
        WHERE run_id = ? AND model = ? AND variant = ?
          AND (status IN ('pending', 'queued') OR (id = ? AND token = ? AND status = 'active'))
          AND EXISTS (SELECT 1 FROM owned)
      `)
      .bind(claim.id, claim.token, claim.run_id, claim.model, claim.variant, claim.id, claim.token),
  ];
}

export async function failScheduledEntry(
  db: D1Database,
  claim: SchedulerClaim,
  failureClass: BenchmarkProfileFailureClass,
  nowIso: string = new Date().toISOString()
): Promise<void> {
  await db.batch(failScheduledEntryStatements(db, claim, failureClass, nowIso));
}

/**
 * A block whose attempts already reached its cap but is still `pending` can never be claimed
 * again (`claimScheduledChunks` refuses it), so nothing would retire it: its run stays
 * `running`, holds a queue slot and leaves a paid request pending. Lowering the cap makes
 * exactly that state reachable from rows an earlier build wrote, so the recovery pass
 * terminalizes them. They land in `failed`, where the unrecorded-failed select below records
 * the lane failure and dispatch finalizes the run — the same terminal state the cap path
 * produces.
 *
 * Bounded per pass: the remaining rows are swept on the next one, so a large backlog cannot
 * hold the recovery pass open. The rows are not read back here — the select below finds them
 * by status.
 *
 * The sweep runs at a maintenance cadence, not on every recovery pass: it is cleanup for rows
 * an earlier build wrote, and a pending backlog can hold six figures. The maintenance
 * cooldown in `scheduler_cooldowns` keeps steady-state dispatch off the scan entirely.
 */
export const SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS = 60_000;
const EXHAUSTED_PENDING_SWEEP_SCOPE = 'maintenance';
const EXHAUSTED_PENDING_SWEEP_KEY = 'exhausted_pending';
export const SCHEDULER_EXHAUSTED_PENDING_CHUNKS_SQL = `
  UPDATE scheduler_chunks SET status = 'failed', slot = NULL, token = NULL, lease_until = 0
  WHERE rowid IN (
    SELECT rowid FROM scheduler_chunks
    WHERE status = 'pending' AND attempts >= 1
      AND attempts >= ${chunkAttemptCapSql('scheduler_chunks')}
    LIMIT 1000
  )
`;

/**
 * Failed chunks of running runs whose lane death is not recorded yet. Starts from the
 * running runs and walks distinct failed lanes with a loose index scan, so steady-state
 * recorded lanes cost one index seek each instead of a scan of every failed chunk. The
 * recursive step continues by explicit column seeks in lane order, matching
 * SCHEDULER_LANE_HEADS_SQL, rather than a row-value predicate that SQLite can leave as
 * a post-filter over an equality seek. The recorded-lane filter runs on the lane key in
 * the outer WHERE before joining chunks.
 * Exported, like the prune statements below, for the query-plan test.
 */
export const SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL = `
  WITH RECURSIVE
  running_run(run_id) AS MATERIALIZED (
    SELECT id FROM benchmark_runs WHERE status = 'running'
  ),
  lane(run_id, model, variant, rep) AS (
    SELECT c.run_id, c.model, c.variant, c.rep FROM (
      SELECT c.run_id, c.model, c.variant, c.rep
      FROM scheduler_chunks AS c
      WHERE c.status = 'failed'
        AND c.run_id IN (SELECT run_id FROM running_run)
      ORDER BY c.run_id, c.model, c.variant, c.rep LIMIT 1
    ) AS c
    UNION ALL
    SELECT c.run_id, c.model, c.variant, c.rep
    FROM lane JOIN scheduler_chunks AS c ON c.rowid = COALESCE(
      (SELECT c3.rowid FROM scheduler_chunks AS c3
        WHERE c3.status = 'failed' AND c3.run_id = lane.run_id
          AND c3.model = lane.model AND c3.variant = lane.variant AND c3.rep > lane.rep
        ORDER BY c3.rep LIMIT 1),
      (SELECT c2.rowid FROM scheduler_chunks AS c2
        WHERE c2.status = 'failed' AND c2.run_id = lane.run_id
          AND c2.model = lane.model AND c2.variant > lane.variant
        ORDER BY c2.variant, c2.rep LIMIT 1),
      (SELECT c1.rowid FROM scheduler_chunks AS c1
        WHERE c1.status = 'failed' AND c1.run_id = lane.run_id
          AND c1.model > lane.model
        ORDER BY c1.model, c1.variant, c1.rep LIMIT 1),
      (SELECT c0.rowid FROM scheduler_chunks AS c0
        WHERE c0.status = 'failed' AND c0.run_id > lane.run_id
          AND c0.run_id IN (SELECT run_id FROM running_run)
        ORDER BY c0.run_id, c0.model, c0.variant, c0.rep LIMIT 1))
  ),
  unrecorded(run_id, model, variant, rep) AS (
    SELECT lane.run_id, lane.model, lane.variant, lane.rep
    FROM lane
    WHERE lane.run_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM run_lane_failures AS failure
        WHERE failure.run_id = lane.run_id AND failure.model = lane.model
          AND failure.variant = lane.variant AND failure.rep = lane.rep
      )
  )
  SELECT chunk.* FROM unrecorded
  CROSS JOIN scheduler_chunks AS chunk
  WHERE chunk.run_id = unrecorded.run_id
    AND chunk.model = unrecorded.model
    AND chunk.variant = unrecorded.variant
    AND chunk.rep = unrecorded.rep
    AND chunk.status = 'failed'
  LIMIT 250
`;

// Terminal runs past the retention window, found from their few scheduler markers rather
// than by scanning benchmark_runs.
const STALE_MARKED_RUNS_CTE = `
  stale_run(run_id) AS MATERIALIZED (
    SELECT marker.run_id FROM scheduler_runs AS marker
    CROSS JOIN benchmark_runs AS run
    WHERE run.id = marker.run_id AND run.status != 'running' AND run.completed_at < ?
    LIMIT 100
  )
`;

export const SCHEDULER_PRUNE_EXECUTIONS_SQL = `
  WITH ${STALE_MARKED_RUNS_CTE}
  DELETE FROM scheduler_executions WHERE rowid IN (
    SELECT execution.rowid FROM scheduler_executions AS execution
    WHERE execution.run_id IN (SELECT run_id FROM stale_run)
      AND NOT EXISTS (SELECT 1 FROM scheduler_chunks WHERE run_id = execution.run_id AND status = 'active')
    LIMIT 1000
  )
`;

/**
 * A run that stopped before its initialization finished holds chunks but never got a
 * marker, so chunk owners are walked one distinct run id at a time instead. Such a run
 * failed by the stale sweep has no completion time, so it ages from its start.
 */
export const SCHEDULER_PRUNE_CHUNKS_SQL = `
  WITH RECURSIVE chunk_run(run_id) AS (
    SELECT * FROM (SELECT run_id FROM scheduler_chunks ORDER BY run_id LIMIT 1)
    UNION ALL
    SELECT (SELECT c.run_id FROM scheduler_chunks AS c
      WHERE c.run_id > chunk_run.run_id ORDER BY c.run_id LIMIT 1)
    FROM chunk_run WHERE chunk_run.run_id IS NOT NULL
  ),
  stale_run(run_id) AS MATERIALIZED (
    SELECT chunk_run.run_id FROM chunk_run
    CROSS JOIN benchmark_runs AS run
    WHERE run.id = chunk_run.run_id AND run.status != 'running'
      AND COALESCE(run.completed_at, run.started_at) < ?
    LIMIT 100
  )
  DELETE FROM scheduler_chunks WHERE id IN (
    SELECT chunk.id FROM scheduler_chunks AS chunk
    WHERE chunk.run_id IN (SELECT run_id FROM stale_run)
      AND chunk.status IN ('completed', 'failed')
    LIMIT 1000
  )
`;

export const SCHEDULER_PRUNE_MARKERS_SQL = `
  WITH ${STALE_MARKED_RUNS_CTE}
  DELETE FROM scheduler_runs WHERE run_id IN (
    SELECT marker.run_id FROM scheduler_runs AS marker
    WHERE marker.run_id IN (SELECT run_id FROM stale_run)
      AND NOT EXISTS (SELECT 1 FROM scheduler_chunks WHERE run_id = marker.run_id)
      AND NOT EXISTS (SELECT 1 FROM scheduler_executions WHERE run_id = marker.run_id)
    LIMIT 1000
  )
`;

export async function recoverChunks(db: D1Database, now: number): Promise<SchedulerClaim[]> {
  const pruneBefore = new Date(now - 24 * 3600_000).toISOString();
  // Read the maintenance window first: when it is open, the legacy sweep statement is not
  // part of the batch at all, so a completion's recovery pass never scans pending rows.
  const sweepWindow = await db
    .prepare('SELECT until FROM scheduler_cooldowns WHERE scope = ? AND key = ?')
    .bind(EXHAUSTED_PENDING_SWEEP_SCOPE, EXHAUSTED_PENDING_SWEEP_KEY)
    .first<{ until: number }>();
  const sweepDue = sweepWindow === null || sweepWindow.until <= now;
  const statements: D1PreparedStatement[] = [
    db.prepare(`WITH RECURSIVE busy_run(run_id) AS (
        SELECT * FROM (
          SELECT c.run_id FROM scheduler_chunks AS c WHERE c.status = 'pending'
          ORDER BY c.run_id LIMIT 1
        )
        UNION ALL
        SELECT (SELECT c.run_id FROM scheduler_chunks AS c
          WHERE c.status = 'pending' AND c.run_id > busy_run.run_id ORDER BY c.run_id LIMIT 1)
        FROM busy_run WHERE busy_run.run_id IS NOT NULL
      )
      UPDATE scheduler_chunks SET status = 'completed', slot = NULL, token = NULL, lease_until = 0
      WHERE status IN ('pending', 'queued')
        AND run_id IN (
          SELECT candidate.run_id FROM (
            SELECT run_id FROM busy_run WHERE run_id IS NOT NULL
            UNION SELECT DISTINCT run_id FROM scheduler_chunks WHERE status = 'queued'
          ) AS candidate
          WHERE NOT EXISTS (
            SELECT 1 FROM benchmark_runs WHERE id = candidate.run_id AND status = 'running')
        )`),
    db
      .prepare(`UPDATE scheduler_chunks SET status = CASE WHEN EXISTS (
        SELECT 1 FROM run_lane_failures WHERE run_id = scheduler_chunks.run_id
          AND model = scheduler_chunks.model AND variant = scheduler_chunks.variant AND rep = scheduler_chunks.rep
      ) THEN 'failed' WHEN EXISTS (
        SELECT 1 FROM benchmark_runs WHERE id = scheduler_chunks.run_id AND status != 'running'
      ) THEN 'completed' WHEN ${chunkIsUserSql('scheduler_chunks')} THEN CASE WHEN lease_reclaims + 1 > ${SCHEDULER_MAX_NO_MODEL_REATTEMPTS} THEN 'failed' ELSE 'pending' END
      WHEN attempts >= ${chunkAttemptCapSql('scheduler_chunks')} THEN 'failed' ELSE 'pending' END,
      attempts = CASE WHEN ${chunkIsUserSql('scheduler_chunks')} THEN MAX(attempts - 1, 0) ELSE attempts END,
      lease_reclaims = CASE WHEN ${chunkIsUserSql('scheduler_chunks')} THEN lease_reclaims + 1 ELSE lease_reclaims END,
      slot = NULL, token = NULL, lease_until = 0
      WHERE status ${LIVE_BENCHMARK_CHUNK_STATUS_SQL} AND lease_until <= ?`)
      .bind(now),
  ];
  if (sweepDue) {
    // The sweep, its window, retention pruning and expired cooldown cleanup commit in the
    // same batch, so a crash cannot run the scans again on the very next pass.
    statements.push(
      db.prepare(SCHEDULER_EXHAUSTED_PENDING_CHUNKS_SQL),
      db
        .prepare(`INSERT INTO scheduler_cooldowns (scope, key, until) VALUES (?, ?, ?)
          ON CONFLICT (scope, key) DO UPDATE SET until = excluded.until`)
        .bind(
          EXHAUSTED_PENDING_SWEEP_SCOPE,
          EXHAUSTED_PENDING_SWEEP_KEY,
          now + SCHEDULER_EXHAUSTED_PENDING_SWEEP_MS
        ),
      db.prepare(SCHEDULER_PRUNE_EXECUTIONS_SQL).bind(pruneBefore),
      db.prepare(SCHEDULER_PRUNE_CHUNKS_SQL).bind(pruneBefore),
      db.prepare(SCHEDULER_PRUNE_MARKERS_SQL).bind(pruneBefore),
      db.prepare('DELETE FROM scheduler_cooldowns WHERE until <= ?').bind(now)
    );
  }
  // Runs after the cap sweep above, so a pending block the sweep just terminalized is
  // reported in this same pass. Unrecorded failed-lane detection stays outside the
  // maintenance window: it is the hot path that records lane death for running runs.
  const unrecordedFailedIndex = statements.length;
  statements.push(db.prepare(SCHEDULER_UNRECORDED_FAILED_CHUNKS_SQL));
  const results = await db.batch<SchedulerClaim>(statements);
  return results[unrecordedFailedIndex]?.results ?? [];
}

/**
 * The settled-work rule: an active chunk is always live; a pending or queued chunk is live
 * unless its lane already dead-lettered. Exported so every settled-run guard uses one text.
 */
export const SCHEDULER_UNSETTLED_CHUNK_PREDICATE = `
  chunk.status IN ('pending', 'queued', 'active')
    AND (chunk.status = 'active' OR NOT EXISTS (
      SELECT 1 FROM run_lane_failures AS failure
      WHERE failure.run_id = chunk.run_id AND failure.model = chunk.model
        AND failure.variant = chunk.variant AND failure.rep = chunk.rep))
`;

/**
 * A `failed` chunk whose lane has no recorded death yet: recovery still owes that lane a
 * `run_lane_failures` row and its pending-output recovery pass. Exported so run finalization
 * never synthesizes a lane death that would race that recovery.
 */
export const SCHEDULER_UNRECORDED_FAILED_CHUNK_PREDICATE = `
  failed_chunk.status = 'failed'
    AND NOT EXISTS (
      SELECT 1 FROM run_lane_failures AS failure
      WHERE failure.run_id = failed_chunk.run_id
        AND failure.model = failed_chunk.model
        AND failure.variant = failed_chunk.variant
        AND failure.rep = failed_chunk.rep)
`;

/** SQL for the run-scoped unrecorded-death probe; exported for the query-plan test. */
export const SCHEDULER_UNRECORDED_FAILED_CHUNK_FOR_RUN_SQL = `
  SELECT 1 FROM scheduler_chunks AS failed_chunk
  WHERE failed_chunk.run_id = ? AND ${SCHEDULER_UNRECORDED_FAILED_CHUNK_PREDICATE}
  LIMIT 1
`;

/** SQL for {@link hasUnsettledChunks}; exported for the query-plan regression test. */
export const SCHEDULER_UNSETTLED_SQL = `
  SELECT 1 FROM scheduler_chunks AS chunk
  WHERE chunk.run_id = ? AND ${SCHEDULER_UNSETTLED_CHUNK_PREDICATE}
  LIMIT 1
`;

/**
 * The settled-scheduler-run condition on `benchmark_runs AS run`: the run is
 * scheduler-initialized and none of its scheduled work is outstanding. Recovery uses this
 * to grade a settled run's durable output before any lane is declared dead.
 */
export const SCHEDULER_SETTLED_RUN_PREDICATE = `(
    EXISTS (SELECT 1 FROM scheduler_runs WHERE run_id = run.id)
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS chunk
      WHERE chunk.run_id = run.id AND ${SCHEDULER_UNSETTLED_CHUNK_PREDICATE}
    )
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS failed_chunk
      WHERE failed_chunk.run_id = run.id AND ${SCHEDULER_UNRECORDED_FAILED_CHUNK_PREDICATE}
    )
  )`;

/** SQL for {@link listSettledSchedulerRuns}; exported for the query-plan regression test. */
export const SCHEDULER_SETTLED_RUNS_SQL = `
  SELECT run.id FROM benchmark_runs AS run
  WHERE run.kind = 'decider' AND run.status = 'running'
    AND ${SCHEDULER_SETTLED_RUN_PREDICATE}
  LIMIT ?
`;

/**
 * Whether a run still has scheduled work that could settle it: an active chunk,
 * or a pending or queued chunk in a lane that has not dead-lettered. Active calls
 * retain their slots and keep runs unsettled even after their entry fails. Runs
 * without scheduler chunks (legacy whole-run work) are always settled.
 */
export async function hasUnsettledChunks(db: D1Database, runId: string): Promise<boolean> {
  const row = await db.prepare(SCHEDULER_UNSETTLED_SQL).bind(runId).first();
  return row !== null;
}

/**
 * Running scheduler-initialized decider runs with no unsettled chunk left, by the
 * same rule as {@link hasUnsettledChunks}. Dispatch finalizes these, since no chunk
 * completion remains to do it.
 */
export async function listSettledSchedulerRuns(db: D1Database, limit: number): Promise<string[]> {
  const rows = await db.prepare(SCHEDULER_SETTLED_RUNS_SQL).bind(limit).all<{ id: string }>();
  return rows.results.map(row => row.id);
}

/**
 * Records one dead-lane row per lane whose scheduler work settled without producing a
 * result for a slot its chunks scheduled: a chunk can complete after a billed provider stop
 * without writing a result. One statement covers every lane, and its guards (`running`,
 * scheduler-initialized, zero unsettled chunks, zero unrecorded failed chunks — the same
 * settled rule dispatch uses) make it commit only on a settled transaction, so it can never
 * kill a lane with live work. The lane shortfall is re-checked here slot by slot (a copied
 * historical result never hides a missing scheduled slot), so a result or a payer pause that
 * lands before this write leaves the lane owing nothing. `INSERT OR IGNORE` keeps an
 * existing cause.
 */
export const SETTLED_INCOMPLETE_LANE_FAILURE_SQL = `
  INSERT OR IGNORE INTO run_lane_failures (
    run_id, model, variant, rep, chunk, shard, failed_at, failure_class
  )
  SELECT ?1, json_extract(lane.value, '$.model'), json_extract(lane.value, '$.variant'),
    CAST(json_extract(lane.value, '$.rep') AS INTEGER), 0, 0, ?2, 'ambiguous_execution'
  FROM json_each(?3) AS lane
  WHERE EXISTS (SELECT 1 FROM benchmark_runs WHERE id = ?1 AND status = 'running')
    AND EXISTS (SELECT 1 FROM scheduler_runs WHERE run_id = ?1)
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS chunk
      WHERE chunk.run_id = ?1 AND ${SCHEDULER_UNSETTLED_CHUNK_PREDICATE}
    )
    AND NOT EXISTS (
      SELECT 1 FROM scheduler_chunks AS failed_chunk
      WHERE failed_chunk.run_id = ?1 AND ${SCHEDULER_UNRECORDED_FAILED_CHUNK_PREDICATE}
    )
    AND NOT EXISTS (
      SELECT 1
      FROM benchmark_case_runs AS live_case
      JOIN pending_decider_outputs AS pending
        ON pending.run_id = live_case.executor_run_id
        AND pending.model = live_case.model
        AND pending.variant = live_case.variant
        AND pending.rep = live_case.rep
        AND pending.case_id = live_case.case_id
      WHERE live_case.executor_run_id = ?1
        AND live_case.status = 'running'
        AND live_case.result_usable = 0
        AND live_case.executor_token IS NOT NULL
        AND live_case.model = json_extract(lane.value, '$.model')
        AND live_case.variant = json_extract(lane.value, '$.variant')
        AND live_case.rep = CAST(json_extract(lane.value, '$.rep') AS INTEGER)
        AND ${livePendingRecoveryCondition({ caseRunAlias: 'live_case', pendingAlias: 'pending', engineParam: '?4', cutoffParam: '?5', nowParam: '?6' })}
    )
    AND EXISTS (
      SELECT 1
      FROM benchmark_runs AS r
      CROSS JOIN scheduler_chunks AS c
      CROSS JOIN json_each(c.case_ids) AS planned
      WHERE r.id = ?1
        AND c.run_id = r.id
        AND c.model = json_extract(lane.value, '$.model')
        AND c.variant = json_extract(lane.value, '$.variant')
        AND c.rep = CAST(json_extract(lane.value, '$.rep') AS INTEGER)
        AND NOT EXISTS (
          SELECT 1 FROM case_results AS cr
          WHERE cr.run_id = r.id
            AND cr.model = c.model
            AND cr.variant = c.variant
            AND cr.rep = c.rep
            AND cr.case_id = planned.value
        )
        AND NOT EXISTS (
          SELECT 1 FROM benchmark_case_runs AS case_run
          WHERE case_run.engine_identity = r.engine_identity
            AND case_run.model = c.model
            AND case_run.variant = c.variant
            AND case_run.rep = c.rep
            AND case_run.case_id = planned.value
            AND case_run.status IN ('cancelled', 'paused')
            AND case_run.result_usable = 0
        )
    )
`;

/**
 * Scheduled slots of one run that hold no result and were not cancelled: the exact lane
 * shortfall a scheduler-initialized run settles on. A copied historical result for another
 * case can never hide a scheduled slot that never produced one. Exported for the
 * query-plan regression test and the settled-run accounting reads.
 */
export const LANE_MISSING_SCHEDULED_CASE_COUNTS_SQL = `
  SELECT chunk.model, chunk.variant, chunk.rep, COUNT(*) AS n
  FROM benchmark_runs AS run
  CROSS JOIN scheduler_chunks AS chunk
  CROSS JOIN json_each(chunk.case_ids) AS planned
  WHERE run.id = ?
    AND chunk.run_id = run.id
    AND NOT EXISTS (
      SELECT 1 FROM case_results AS cr
      WHERE cr.run_id = run.id
        AND cr.model = chunk.model
        AND cr.variant = chunk.variant
        AND cr.rep = chunk.rep
        AND cr.case_id = planned.value
    )
    AND NOT EXISTS (
      SELECT 1 FROM benchmark_case_runs AS case_run
      WHERE case_run.engine_identity = run.engine_identity
        AND case_run.model = chunk.model
        AND case_run.variant = chunk.variant
        AND case_run.rep = chunk.rep
        AND case_run.case_id = planned.value
        AND case_run.status IN ('cancelled', 'paused')
        AND case_run.result_usable = 0
    )
  GROUP BY chunk.model, chunk.variant, chunk.rep
`;

/** Statement for {@link SETTLED_INCOMPLETE_LANE_FAILURE_SQL}; exported for honest tests. */
export function recordSettledIncompleteLanesStatement(
  db: D1Database,
  input: {
    runId: string;
    lanes: readonly { model: string; variant: string; rep: number }[];
    failedAtIso: string;
    currentEngineIdentity: string;
    now?: number;
  }
): D1PreparedStatement {
  const now = input.now ?? Date.now();
  return db
    .prepare(SETTLED_INCOMPLETE_LANE_FAILURE_SQL)
    .bind(
      input.runId,
      input.failedAtIso,
      JSON.stringify(
        input.lanes.map(lane => ({ model: lane.model, variant: lane.variant, rep: lane.rep }))
      ),
      input.currentEngineIdentity,
      settledPendingRecoveryCutoffIso(now),
      now
    );
}

/**
 * The per-run paid-execution ledger insert. It writes a row only while the run holds an
 * active chunk lease covering this key's case, the run is still running, and the lane has
 * not failed.
 */
function beginPaidCaseStatement(
  db: D1Database,
  key: PaidExecutionKey,
  now: number
): D1PreparedStatement {
  return db
    .prepare(`
    INSERT INTO scheduler_executions (run_id, model, variant, rep, case_id, token, started_at,
      prompt_revision)
    SELECT ?, ?, ?, ?, ?, ?, ?, (SELECT measurement_revision FROM benchmark_runs WHERE id = ?)
    WHERE EXISTS (
      SELECT 1 FROM scheduler_chunks WHERE run_id = ? AND model = ? AND variant = ? AND rep = ?
        AND token = ? AND status = 'active' AND lease_until > ?
        AND EXISTS (SELECT 1 FROM json_each(case_ids) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM benchmark_runs WHERE id = scheduler_chunks.run_id AND status = 'running')
        AND NOT EXISTS (
          SELECT 1 FROM run_lane_failures AS failure
          WHERE failure.run_id = scheduler_chunks.run_id AND failure.model = scheduler_chunks.model
            AND failure.variant = scheduler_chunks.variant AND failure.rep = scheduler_chunks.rep
        )
    )
    ON CONFLICT DO NOTHING
  `)
    .bind(
      key.runId,
      key.model,
      key.variant,
      key.rep,
      key.caseId,
      key.token,
      now,
      key.runId,
      key.runId,
      key.model,
      key.variant,
      key.rep,
      key.token,
      now,
      key.caseId
    );
}

export async function beginPaidCase(
  db: D1Database,
  key: PaidExecutionKey,
  now: number = Date.now()
): Promise<boolean> {
  const result = await beginPaidCaseStatement(db, key, now).run();
  return result.meta.changes > 0;
}

/**
 * The prompt transport that opened this case's paid call, or null when no paid call is
 * ledgered. An execution first opened before this transport existed keeps its default.
 */
export async function getPaidCasePromptRevision(
  db: D1Database,
  key: PaidExecutionKey
): Promise<number | null> {
  const row = await db
    .prepare(`SELECT prompt_revision FROM scheduler_executions
    WHERE run_id = ? AND model = ? AND variant = ? AND rep = ? AND case_id = ? AND token = ?
      AND (? IS NULL OR started_at = ?)`)
    .bind(
      key.runId,
      key.model,
      key.variant,
      key.rep,
      key.caseId,
      key.token,
      key.attemptStartedAt ?? null,
      key.attemptStartedAt ?? null
    )
    .first<{ prompt_revision: number }>();
  return row?.prompt_revision ?? null;
}

/** Reads the ledgered paid call's start; batchable for callers already in a D1 transaction. */
export function getPaidCaseStartedAtStatement(
  db: D1Database,
  key: Omit<PaidExecutionKey, 'token'>
): D1PreparedStatement {
  return db
    .prepare(`SELECT started_at FROM scheduler_executions
    WHERE run_id = ? AND model = ? AND variant = ? AND rep = ? AND case_id = ?`)
    .bind(key.runId, key.model, key.variant, key.rep, key.caseId);
}

/** When the ledgered paid call for this case started, whichever claim token opened it. */
export async function getPaidCaseStartedAt(
  db: D1Database,
  key: Omit<PaidExecutionKey, 'token'>
): Promise<number | null> {
  const row = await getPaidCaseStartedAtStatement(db, key).first<{ started_at: number }>();
  return row?.started_at ?? null;
}

/**
 * Moves a ledgered case's start to a further paid call its own token makes.
 *
 * `now` is the start the row moves to. `leaseClock` is the instant the chunk's lease is checked
 * against, defaulting to `now`; a caller that also moves a second row in the same batch passes
 * the SAME instant to both, because two different clocks would let a lease expire between them
 * and apply one statement while the other refuses.
 */
export function restartPaidCaseStatement(
  db: D1Database,
  key: PaidExecutionKey,
  now: number,
  leaseClock: number = now
): D1PreparedStatement {
  return db
    .prepare(`UPDATE scheduler_executions SET started_at = ?
    WHERE run_id = ? AND model = ? AND variant = ? AND rep = ? AND case_id = ? AND token = ?
      AND (? IS NULL OR started_at = ?)
      AND EXISTS (
        SELECT 1 FROM scheduler_chunks AS chunk
        WHERE chunk.run_id = scheduler_executions.run_id AND chunk.model = scheduler_executions.model
          AND chunk.variant = scheduler_executions.variant AND chunk.rep = scheduler_executions.rep
          AND chunk.token = scheduler_executions.token AND chunk.status = 'active' AND chunk.lease_until > ?
      )
      AND EXISTS (
        SELECT 1 FROM benchmark_runs
        WHERE id = scheduler_executions.run_id AND status = 'running'
      )
      AND NOT EXISTS (
        SELECT 1 FROM run_lane_failures AS failure
        WHERE failure.run_id = scheduler_executions.run_id AND failure.model = scheduler_executions.model
          AND failure.variant = scheduler_executions.variant AND failure.rep = scheduler_executions.rep
      )`)
    .bind(
      now,
      key.runId,
      key.model,
      key.variant,
      key.rep,
      key.caseId,
      key.token,
      key.attemptStartedAt ?? null,
      key.attemptStartedAt ?? null,
      leaseClock
    );
}

/** The owned-claim guard a retry's ledger restart and its attempt spend share. */
function retryGuardSql(): string {
  return `EXISTS (
        SELECT 1 FROM scheduler_executions AS execution
        WHERE execution.run_id = scheduler_chunks.run_id
          AND execution.model = scheduler_chunks.model
          AND execution.variant = scheduler_chunks.variant
          AND execution.rep = scheduler_chunks.rep
          AND execution.token = scheduler_chunks.token
      )
      AND EXISTS (
        SELECT 1 FROM benchmark_runs
        WHERE id = scheduler_chunks.run_id AND status = 'running'
      )
      AND NOT EXISTS (
        SELECT 1 FROM run_lane_failures AS failure
        WHERE failure.run_id = scheduler_chunks.run_id AND failure.model = scheduler_chunks.model
          AND failure.variant = scheduler_chunks.variant AND failure.rep = scheduler_chunks.rep
      )`;
}

/**
 * Spends one further automatic attempt of a block for a retry the same invocation is about
 * to make (the platform empty-output retry). It is the same counter the scheduler spends on
 * every claim and deferral, so a claim plus this retry can never exceed the run's cap: the
 * statement reports zero changes once the block has spent its automatic attempts, and the
 * caller then keeps the attempt it already measured instead of paying again.
 *
 * Its guard is the one the retry's ledger restart uses (our own active claim, a live run, a
 * lane that has not dead-lettered, and this claim's ledger row), so an attempt is never
 * spent on a retry the ledger would refuse.
 */
export function consumeRetryAttemptStatement(
  db: D1Database,
  id: string,
  token: string,
  now: number
): D1PreparedStatement {
  return db
    .prepare(`UPDATE scheduler_chunks SET attempts = attempts + 1
    WHERE id = ? AND token = ? AND status = 'active' AND lease_until > ?
      AND attempts + 1 <= ${chunkAttemptCapSql('scheduler_chunks')}
      AND ${retryGuardSql()}`)
    .bind(id, token, now);
}

/** Returns the attempt a retry spent when that retry never reached the model. */
export function refundRetryAttemptStatement(
  db: D1Database,
  id: string,
  token: string
): D1PreparedStatement {
  return db
    .prepare(`UPDATE scheduler_chunks SET attempts = MAX(attempts - 1, 0)
    WHERE id = ? AND token = ? AND status = 'active' AND attempts > 0`)
    .bind(id, token);
}

/**
 * Undo a retry that provably never reached the model, after the retry's ledger start was moved
 * and its attempt was spent: both are given back.
 *
 * Every write names this claim's own token, and the chunk is addressed by the claim's id: a
 * chunk id is the JSON of the block's position, never the run id. Best effort by design — the
 * block is already deferring, and a failed refund must not turn a wait into a lane death.
 */
export async function refundUnspentRetryAttempt(
  db: D1Database,
  input: RetryRefundInput
): Promise<void> {
  // Both reverts check the lease against ONE instant. The ledger statement's `now` is the
  // start it writes, so its lease clock is passed separately: with the revert target as the
  // clock, a lease expiring between the first start and the retry start would satisfy the
  // ledger revert and refuse the canonical one, leaving the two starts disagreeing.
  const leaseClock = Date.now();
  await db
    .batch([
      refundRetryAttemptStatement(db, input.claim.id, input.claim.token),
      restartPaidCaseStatement(
        db,
        { ...input.execution, attemptStartedAt: input.startedAt },
        input.execution.attemptStartedAt,
        leaseClock
      ),
      revertRetryCanonicalStartStatement(db, input, leaseClock),
    ])
    .catch((error: unknown) => input.onError?.(error));
}

/**
 * Puts the canonical case-run start back to the first attempt's, for a retry that never
 * reached the model.
 *
 * Its guard is the ledger revert's, term for term, because both run in the same batch and
 * must apply together or not at all: this claim's ledger row (`scheduler_executions`, same
 * run, model, variant, rep, case and token), an active unexpired lease on the claimed chunk,
 * a run still `running`, and no recorded lane failure for that lane. A canonical revert that
 * could apply while the ledger one refuses would put the two starts back out of step, which
 * is exactly what RunnerCancel's live check compares.
 *
 * Bind order: the revert's timestamp twice, the case key's five columns, the executor run id
 * and token, then the lease clock — the same instant the ledger revert in this batch checks,
 * so the two statements apply together or refuse together.
 */
export function revertRetryCanonicalStartStatement(
  db: D1Database,
  input: RetryRefundInput,
  leaseClock: number
): D1PreparedStatement {
  const startedAt = new Date(input.execution.attemptStartedAt).toISOString();
  return db
    .prepare(
      `UPDATE benchmark_case_runs SET started_at = ?, updated_at = ?
      WHERE engine_identity = ? AND model = ? AND variant = ? AND rep = ? AND case_id = ?
        AND executor_run_id = ? AND executor_token = ? AND status = 'running'
        AND EXISTS (
          SELECT 1 FROM scheduler_executions AS ledger
          WHERE ledger.run_id = benchmark_case_runs.executor_run_id
            AND ledger.model = benchmark_case_runs.model
            AND ledger.variant = benchmark_case_runs.variant
            AND ledger.rep = benchmark_case_runs.rep
            AND ledger.case_id = benchmark_case_runs.case_id
            AND ledger.token = benchmark_case_runs.executor_token
            AND EXISTS (
              SELECT 1 FROM scheduler_chunks AS chunk
              WHERE chunk.run_id = ledger.run_id AND chunk.model = ledger.model
                AND chunk.variant = ledger.variant AND chunk.rep = ledger.rep
                AND chunk.token = ledger.token
                AND chunk.status = 'active' AND chunk.lease_until > ?
            )
            AND EXISTS (SELECT 1 FROM benchmark_runs WHERE id = ledger.run_id AND status = 'running')
            AND NOT EXISTS (
              SELECT 1 FROM run_lane_failures AS failure
              WHERE failure.run_id = ledger.run_id AND failure.model = ledger.model
                AND failure.variant = ledger.variant AND failure.rep = ledger.rep
            )
        )`
    )
    .bind(
      startedAt,
      startedAt,
      input.engineIdentity,
      input.execution.model,
      input.execution.variant,
      input.execution.rep,
      input.execution.caseId,
      input.execution.runId,
      input.claim.token,
      leaseClock
    );
}

type RetryRefundInput = {
  /** The claim the retry ran under. */
  claim: { id: string; token: string };
  /** The canonical case row's engine identity. */
  engineIdentity: string;
  /** The case whose ledger start the retry moved. */
  execution: PaidExecutionKey & { attemptStartedAt: number };
  /** The start the retry wrote; reverting restores `execution.attemptStartedAt`. */
  startedAt: number;
  onError?: (error: unknown) => void;
};

export async function restartPaidCase(
  db: D1Database,
  key: PaidExecutionKey,
  now: number
): Promise<boolean> {
  const result = await restartPaidCaseStatement(db, key, now).run();
  return result.meta.changes > 0;
}

export function schedulerBackoffSeconds(attempts: number): number {
  return Math.min(300, 15 * 2 ** Math.min(attempts - 1, 5));
}

export async function clearUnbilledCase(
  db: D1Database,
  key: Omit<PaidExecutionKey, 'token'> & { token?: string }
): Promise<void> {
  if (key.token === undefined && key.attemptStartedAt === undefined) {
    throw new Error('Unbilled cleanup requires a claim token or attempt generation.');
  }
  const bindings = [
    key.runId,
    key.model,
    key.variant,
    key.rep,
    key.caseId,
    key.token ?? null,
    key.attemptStartedAt ?? null,
  ];
  await db.batch([
    db
      .prepare(`
        DELETE FROM pending_decider_outputs
        WHERE run_id = ?1 AND model = ?2 AND variant = ?3 AND rep = ?4 AND case_id = ?5
          AND EXISTS (
            SELECT 1 FROM scheduler_executions
            WHERE run_id = ?1 AND model = ?2 AND variant = ?3 AND rep = ?4 AND case_id = ?5
              AND (?6 IS NULL OR token = ?6) AND (?7 IS NULL OR started_at = ?7)
          )
      `)
      .bind(...bindings),
    db
      .prepare(`
        DELETE FROM scheduler_executions
        WHERE run_id = ?1 AND model = ?2 AND variant = ?3 AND rep = ?4 AND case_id = ?5
          AND (?6 IS NULL OR token = ?6) AND (?7 IS NULL OR started_at = ?7)
      `)
      .bind(...bindings),
  ]);
}

/**
 * Cools the throttled model, keeping the later deadline when a cooldown is already
 * active. Other models stay claimable: a throttle names no upstream, because the
 * gateway's aggregator picks one per request. Cooldowns are matched by the dispatch
 * pass instead of stamped on each pending chunk, so one throttle event never
 * rewrites the whole backlog.
 */
export async function cooldownModel(db: D1Database, model: string, until: number): Promise<void> {
  await cooldownStatement(db, 'model', model, until).run();
}

/** Holds every dispatch until `until`: a catalog that cannot load fails every chunk alike. */
export async function cooldownCatalog(db: D1Database, until: number): Promise<void> {
  await cooldownStatement(db, 'catalog', 'catalog', until).run();
}
