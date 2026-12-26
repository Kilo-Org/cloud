import type {
  AutoRouter,
  BenchmarkProfileEntryStatus,
  BenchmarkProfileFailure,
  BenchmarkProfileQuotaError,
  BenchmarkProfileStatus,
  BenchmarkProfileStatusesResponse,
  BenchmarkPair,
  PolicySettingSource,
} from '@kilocode/auto-routing-contracts';
import {
  BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH,
  MAX_POOL_ENTRIES,
  MeasuredAsModelIdSchema,
  benchmarkPairKey,
  resolveEffectivePolicy,
} from '@kilocode/auto-routing-contracts';
import type { BatchItem } from 'drizzle-orm/batch';
import { and, asc, eq, getTableColumns, gte, inArray, or, sql } from 'drizzle-orm';
import { drizzle, type DrizzleD1Database } from 'drizzle-orm/d1';
import { benchmarkProfiles, profileRequestEvents } from './db-schema';
import { variantFromStorage, variantToStorage } from './reasoning-effort';
import { computeEngineIdentity } from './run';
import { noLiveBenchmarkChunks } from './profile-entry-claims';
import { parseProfileState, wireProfileFailure, wireProfileStatus } from './profile-failure';
import { readyProfileSql } from './profile-readiness';

/** Rolling 24h owner admission limit per base router (charged new/retry only). */
export const PROFILE_ADMISSION_LIMIT = 20;
export const PROFILE_ADMISSION_WINDOW_MS = 24 * 60 * 60 * 1000;

export const MISSING_PROFILE_FAILURE_REASON = 'Benchmark profile missing; retry to request it.';

export type ProfileOwnerType = 'user' | 'org';

export type ProfileRow = typeof benchmarkProfiles.$inferSelect;

export type CurrentProfileContext = {
  router?: AutoRouter;
  engineIdentity: string;
  repetitions: number;
};

/**
 * Shared currency predicate: a profile row is current only when it was measured
 * (or is being measured) under the live decider engine identity and the router's
 * decider repetitions, for the same exact Pool entry (model + variant). Platform and
 * owner-pool tables require it; custom routers serve an older ready row flagged
 * stale instead (ADR 0005).
 */
export function isCurrentBenchmarkProfile(
  row: Pick<ProfileRow, 'model' | 'variant' | 'engine_identity' | 'repetitions'> & {
    router?: AutoRouter;
  },
  current: CurrentProfileContext,
  entry: BenchmarkPair
): boolean {
  return (
    (row.router ?? 'efficient') === (current.router ?? 'efficient') &&
    row.model === entry.model &&
    row.variant === variantToStorage(entry.variant) &&
    row.engine_identity === current.engineIdentity &&
    row.repetitions === current.repetitions
  );
}

/**
 * The row carrying a permanent (`unavailable`) verdict for the pair at any repetition count
 * of the current engine and router, if one exists. The current repetition's own row wins;
 * otherwise the lowest repetition count is chosen so scan/index order never changes the
 * reported failure metadata.
 */
function permanentPairVerdictRow(
  rows: readonly ProfileRow[],
  current: CurrentProfileContext,
  entry: BenchmarkPair
): ProfileRow | undefined {
  let verdict: ProfileRow | undefined;
  for (const row of rows) {
    if (
      (row.router ?? 'efficient') !== (current.router ?? 'efficient') ||
      row.model !== entry.model ||
      row.variant !== variantToStorage(entry.variant) ||
      row.engine_identity !== current.engineIdentity ||
      row.status !== 'unavailable'
    ) {
      continue;
    }
    if (
      verdict === undefined ||
      row.repetitions === current.repetitions ||
      (verdict.repetitions !== current.repetitions && row.repetitions < verdict.repetitions)
    ) {
      verdict = row;
    }
  }
  return verdict;
}

/**
 * Whether a permanent pair verdict overrides the exact current row. A ready/running row
 * keeps serving and an `unavailable` current row keeps its own failure metadata; only an
 * unmeasured current row (pending/failed) or a missing one reports the sibling verdict.
 */
function permanentVerdictOverridesCurrentRow(currentRow: ProfileRow | undefined): boolean {
  return (
    currentRow === undefined || currentRow.status === 'pending' || currentRow.status === 'failed'
  );
}

export function currentProfileContextFromConfig(
  config: PolicySettingSource
): CurrentProfileContext & { router: AutoRouter } {
  return {
    router: config.router,
    engineIdentity: computeEngineIdentity('decider', config.router),
    repetitions: resolveEffectivePolicy(config).deciderRepetitions,
  };
}

export type AdmissionClass =
  | {
      kind: 'report';
      status: BenchmarkProfileStatus;
      failureReason?: string | null;
      failure?: BenchmarkProfileFailure;
    }
  | { kind: 'admit'; charged: boolean };

/**
 * Pure classification of one entry against existing registry rows for that
 * exact pair. `retry` is true when the owner listed this entry in retryEntries.
 * An explicit owner retry re-admits a retryable failed row and is charged. A
 * permanently failed pair is only reported: the owner cannot re-admit it by
 * paying, because re-admission is an explicit admin action after the catalog
 * proves the model runnable today. Nothing re-admits a failed row automatically.
 *
 * The permanent verdict is scoped exactly like the attempt history and the paid
 * quote/permit: (router, model, variant, engine identity), across repetition counts. A
 * permanent row at another repetition count of the same engine therefore blocks this
 * admission too — otherwise a new-repetition row would be admitted into a pair the
 * permit path refuses. A row from another engine or router never blocks.
 */
export function classifyProfileAdmission(
  entryRows: readonly ProfileRow[],
  current: CurrentProfileContext,
  entry: BenchmarkPair,
  retry: boolean,
  hasHistory: boolean = entryRows.length > 0
): AdmissionClass {
  const currentRow = entryRows.find(row => isCurrentBenchmarkProfile(row, current, entry));
  // A permanent verdict on the pair takes precedence over any unmeasured current row:
  // claiming refuses the pair, so a pending or retryable row would otherwise report work
  // that can never run, and an owner retry would re-admit it into the same refusal.
  const permanentVerdict = permanentPairVerdictRow(entryRows, current, entry);
  if (permanentVerdict && permanentVerdictOverridesCurrentRow(currentRow)) {
    const failure = wireProfileFailure(parseProfileState(permanentVerdict));
    return {
      kind: 'report',
      status: 'failed',
      failureReason: permanentVerdict.failure_reason,
      ...(failure ? { failure } : {}),
    };
  }
  if (currentRow) {
    const state = parseProfileState(currentRow);
    const failure = wireProfileFailure(state);
    if (!failure) return { kind: 'report', status: wireProfileStatus(state) };
    if (retry && failure.kind === 'retryable') {
      return { kind: 'admit', charged: true };
    }
    return {
      kind: 'report',
      status: 'failed',
      failureReason: currentRow.failure_reason,
      failure,
    };
  }

  // No current or permanently failed row: stale history (free) or never seen (charged).
  if (hasHistory || entryRows.length > 0) {
    return { kind: 'admit', charged: false };
  }
  return { kind: 'admit', charged: true };
}

export function computeQuotaRetryAt(
  oldestInWindowAdmittedAt: string,
  nowMs: number = Date.now()
): string {
  const oldestMs = Date.parse(oldestInWindowAdmittedAt);
  if (Number.isNaN(oldestMs)) {
    return new Date(nowMs + PROFILE_ADMISSION_WINDOW_MS).toISOString();
  }
  return new Date(oldestMs + PROFILE_ADMISSION_WINDOW_MS).toISOString();
}

export function boundFailureReason(reason: string | null | undefined): string | null {
  if (reason == null) return null;
  if (reason.length <= BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH) return reason;
  return reason.slice(0, BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH);
}

function assertUniquePairs(pairs: readonly BenchmarkPair[]): void {
  if (pairs.length === 0 || new Set(pairs.map(pair => pair.model)).size > MAX_POOL_ENTRIES) {
    throw new ProfileValidationError(
      `pairs must contain at least one exact pair and at most ${MAX_POOL_ENTRIES} models`
    );
  }
  const seen = new Set<string>();
  for (const pair of pairs) {
    const key = benchmarkPairKey(pair);
    if (seen.has(key)) throw new ProfileValidationError(`Duplicate benchmark pair: ${key}`);
    seen.add(key);
  }
}

export class ProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileValidationError';
  }
}

export class ProfileQuotaExceededError extends Error {
  readonly quota: BenchmarkProfileQuotaError;

  constructor(quota: BenchmarkProfileQuotaError) {
    super(quota.error);
    this.name = 'ProfileQuotaExceededError';
    this.quota = quota;
  }
}

export class ProfileConfigMissingError extends Error {
  constructor(
    message = 'benchmark config not set: save it in the admin panel before registering profiles'
  ) {
    super(message);
    this.name = 'ProfileConfigMissingError';
  }
}

function entryKeyFromRow(row: Pick<ProfileRow, 'model' | 'variant'>): string {
  return benchmarkPairKey({ model: row.model, variant: variantFromStorage(row.variant) });
}

/**
 * Deduplicated `(model, variant)` pairs for one `json_each` parameter. Keeping the
 * requested pairs in a single bound JSON value keeps expanded pools far below
 * D1's bound-parameter ceiling and makes SQLite drive the composite primary-key
 * seek from the requested pairs instead of scanning every variant of a model.
 */
function requestedPairsJson(pairs: readonly BenchmarkPair[]): string {
  const seen = new Set<string>();
  const requested: Array<[string, string]> = [];
  for (const pair of pairs) {
    const key = benchmarkPairKey(pair);
    if (seen.has(key)) continue;
    seen.add(key);
    requested.push([pair.model, variantToStorage(pair.variant)]);
  }
  return JSON.stringify(requested);
}

function profileRowsForPairsStatement(
  orm: DrizzleD1Database,
  router: AutoRouter,
  pairs: readonly BenchmarkPair[]
) {
  const wanted = requestedPairsJson(pairs);
  return orm
    .select(getTableColumns(benchmarkProfiles))
    .from(sql`json_each(${wanted}) AS wanted`)
    .crossJoin(benchmarkProfiles)
    .where(
      and(
        eq(benchmarkProfiles.router, router),
        sql`${benchmarkProfiles.model} = wanted.value ->> 0`,
        sql`${benchmarkProfiles.variant} = wanted.value ->> 1`
      )
    );
}

export async function loadProfileRowsForPairs(
  db: D1Database,
  router: AutoRouter,
  pairs: readonly BenchmarkPair[]
): Promise<ProfileRow[]> {
  if (pairs.length === 0) return [];
  return profileRowsForPairsStatement(drizzle(db), router, pairs);
}

type ProfileReadRow = Omit<ProfileRow, 'model' | 'router' | 'variant'> & {
  model: string | null;
  router: string | null;
  variant: string | null;
  requested_model?: string | null;
  requested_variant?: string | null;
  has_history?: number | boolean | null;
};

/**
 * The admission pre-read returns only current-engine rows that can affect the
 * admission verdict for a requested pair: the current repetition row (whatever
 * its status) plus permanent (`unavailable`) siblings at any repetition count.
 * A short-circuited EXISTS probe records whether any retained history exists for
 * the exact pair when no such row joined, so stale history stays free without
 * hydrating historical rows.
 */
function admissionReadStatement(
  orm: DrizzleD1Database,
  router: AutoRouter,
  current: CurrentProfileContext,
  pairs: readonly BenchmarkPair[]
) {
  const wanted = requestedPairsJson(pairs);
  return orm
    .select({
      ...getTableColumns(benchmarkProfiles),
      requested_model: sql<string>`wanted.value ->> 0`.as('requested_model'),
      requested_variant: sql<string>`wanted.value ->> 1`.as('requested_variant'),
      has_history: sql<number>`CASE WHEN ${benchmarkProfiles.model} IS NOT NULL THEN 1 ELSE EXISTS (
        SELECT 1 FROM benchmark_profiles AS history
        WHERE history.router = ${router}
          AND history.model = wanted.value ->> 0
          AND history.variant = wanted.value ->> 1
      ) END`.as('has_history'),
    })
    .from(sql`json_each(${wanted}) AS wanted`)
    .leftJoin(
      benchmarkProfiles,
      sql`${benchmarkProfiles.router} = ${router}
       AND ${benchmarkProfiles.model} = wanted.value ->> 0
       AND ${benchmarkProfiles.variant} = wanted.value ->> 1
       AND ${benchmarkProfiles.engine_identity} = ${current.engineIdentity}
       AND (${benchmarkProfiles.repetitions} = ${current.repetitions}
            OR ${benchmarkProfiles.status} = 'unavailable')`
    );
}

/**
 * Status pre-read: one LEFT JOIN row per requested pair carrying the exact current row
 * (when present) plus any permanent (`unavailable`) sibling at another repetition count,
 * and the existence of any retained history for stale detection. The history probe is
 * short-circuited when a current row joined.
 */
function statusReadStatement(
  orm: DrizzleD1Database,
  router: AutoRouter,
  current: CurrentProfileContext,
  pairs: readonly BenchmarkPair[]
) {
  const wanted = requestedPairsJson(pairs);
  return orm
    .select({
      ...getTableColumns(benchmarkProfiles),
      requested_model: sql<string>`wanted.value ->> 0`.as('requested_model'),
      requested_variant: sql<string>`wanted.value ->> 1`.as('requested_variant'),
      has_history: sql<number>`CASE WHEN ${benchmarkProfiles.model} IS NOT NULL THEN 1 ELSE EXISTS (
        SELECT 1 FROM benchmark_profiles AS history
        WHERE history.router = ${router}
          AND history.model = wanted.value ->> 0
          AND history.variant = wanted.value ->> 1
      ) END`.as('has_history'),
    })
    .from(sql`json_each(${wanted}) AS wanted`)
    .leftJoin(
      benchmarkProfiles,
      sql`${benchmarkProfiles.router} = ${router}
       AND ${benchmarkProfiles.model} = wanted.value ->> 0
       AND ${benchmarkProfiles.variant} = wanted.value ->> 1
       AND ${benchmarkProfiles.engine_identity} = ${current.engineIdentity}
       AND (${benchmarkProfiles.repetitions} = ${current.repetitions}
            OR ${benchmarkProfiles.status} = 'unavailable')`
    );
}

/**
 * Post-batch read of the exact five-column primary-key current rows for the
 * admitted pairs. Driving from `json_each` with an explicit CROSS JOIN makes
 * SQLite seek the composite primary key per pair instead of scanning retained
 * history.
 */
function currentProfileRowsForPairsStatement(
  orm: DrizzleD1Database,
  router: AutoRouter,
  current: CurrentProfileContext,
  pairs: readonly BenchmarkPair[]
) {
  const wanted = requestedPairsJson(pairs);
  return orm
    .select(getTableColumns(benchmarkProfiles))
    .from(sql`json_each(${wanted}) AS wanted`)
    .crossJoin(benchmarkProfiles)
    .where(
      and(
        eq(benchmarkProfiles.router, router),
        sql`${benchmarkProfiles.model} = wanted.value ->> 0`,
        sql`${benchmarkProfiles.variant} = wanted.value ->> 1`,
        eq(benchmarkProfiles.engine_identity, current.engineIdentity),
        eq(benchmarkProfiles.repetitions, current.repetitions)
      )
    );
}

function groupProfileReadRows(rows: readonly ProfileReadRow[]): {
  byEntry: Map<string, ProfileRow[]>;
  historyKeys: Set<string>;
} {
  const byEntry = new Map<string, ProfileRow[]>();
  const historyKeys = new Set<string>();
  for (const row of rows) {
    const hasRequestedPair = row.requested_model !== undefined;
    const model = hasRequestedPair ? row.requested_model : row.model;
    if (model == null) continue;
    const variantStorage = hasRequestedPair ? (row.requested_variant ?? '') : (row.variant ?? '');
    const key = benchmarkPairKey({
      model,
      variant: variantFromStorage(variantStorage),
    });
    if (!hasRequestedPair || Number(row.has_history) === 1) {
      historyKeys.add(key);
    }
    if (row.model == null) continue;
    const profileRow = row as ProfileRow;
    const list = byEntry.get(key);
    if (list) list.push(profileRow);
    else byEntry.set(key, [profileRow]);
  }
  return { byEntry, historyKeys };
}

export async function listReadyPlatformMeasurements(
  db: D1Database,
  router: AutoRouter
): Promise<BenchmarkPair[]> {
  const rows = await drizzle(db)
    .selectDistinct({ model: benchmarkProfiles.model, variant: benchmarkProfiles.variant })
    .from(benchmarkProfiles)
    .where(
      and(eq(benchmarkProfiles.router, router), sql.raw(readyProfileSql('benchmark_profiles')))
    )
    .orderBy(asc(benchmarkProfiles.model), asc(benchmarkProfiles.variant));
  return rows
    .filter(row => MeasuredAsModelIdSchema.safeParse(row.model).success)
    .map(row => ({ ...row, variant: variantFromStorage(row.variant) }));
}

function groupRowsByEntry(rows: readonly ProfileRow[]): Map<string, ProfileRow[]> {
  const map = new Map<string, ProfileRow[]>();
  for (const row of rows) {
    const key = entryKeyFromRow(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

function statusFromRow(entry: BenchmarkPair, row: ProfileRow): BenchmarkProfileEntryStatus {
  const state = parseProfileState(row);
  const failure = wireProfileFailure(state);
  return {
    entry,
    status: wireProfileStatus(state),
    failureReason: failure ? boundFailureReason(row.failure_reason) : null,
    ...(failure ? { failure } : {}),
  };
}

function pendingStatus(entry: BenchmarkPair): BenchmarkProfileEntryStatus {
  return { entry, status: 'pending', failureReason: null };
}

function missingStatus(entry: BenchmarkPair): BenchmarkProfileEntryStatus {
  return {
    entry,
    status: 'failed',
    failureReason: MISSING_PROFILE_FAILURE_REASON,
  };
}

export function buildPendingUpsertValues(
  entry: BenchmarkPair,
  current: CurrentProfileContext,
  nowIso: string
): typeof benchmarkProfiles.$inferInsert {
  return {
    router: current.router ?? 'efficient',
    model: entry.model,
    variant: variantToStorage(entry.variant),
    engine_identity: current.engineIdentity,
    repetitions: current.repetitions,
    status: 'pending',
    run_id: null,
    failure_reason: null,
    requested_at: nowIso,
    updated_at: nowIso,
    completed_at: null,
    // An owner asked for this row. The platform flag is left to the platform
    // sync — a row can be wanted by both.
    platform_requested: false,
    user_requested: true,
  };
}

/**
 * Mark every submitted entry as user-requested, whatever its current status.
 *
 * Admission alone is not enough: an entry the platform sync already created is
 * reported (not admitted), so nothing would record that an owner wants it. When
 * the platform list later drops that model its flag is cleared, and the row
 * would fall out of both queues — pending forever, in nobody's queue, and not
 * `failed` so no retry could rescue it.
 */
export function claimUserRequestedStatement(
  orm: ReturnType<typeof drizzle>,
  pairs: readonly BenchmarkPair[],
  current: CurrentProfileContext,
  nowIso: string
) {
  if (pairs.length === 0) {
    throw new Error('claimUserRequestedStatement requires at least one pair');
  }
  // One JSON parameter keeps every expanded pair under D1's bound-variable limit.
  return orm
    .update(benchmarkProfiles)
    .set({ user_requested: true, updated_at: nowIso })
    .where(
      and(
        eq(benchmarkProfiles.router, current.router ?? 'efficient'),
        eq(benchmarkProfiles.engine_identity, current.engineIdentity),
        eq(benchmarkProfiles.repetitions, current.repetitions),
        eq(benchmarkProfiles.user_requested, false),
        sql`EXISTS (SELECT 1 FROM json_each(${JSON.stringify(
          pairs.map(pair => ({ model: pair.model, variant: variantToStorage(pair.variant) }))
        )}) requested
      WHERE json_extract(requested.value, '$.model') = ${benchmarkProfiles.model}
        AND json_extract(requested.value, '$.variant') = ${benchmarkProfiles.variant})`
      )
    );
}

const PROFILE_PK_TARGET = [
  benchmarkProfiles.router,
  benchmarkProfiles.model,
  benchmarkProfiles.variant,
  benchmarkProfiles.engine_identity,
  benchmarkProfiles.repetitions,
] as const;

/**
 * Register-path upsert: insert a pending current row, or only transition an
 * existing current failed row, retryable or permanent, to `pending`. Never
 * regresses pending/running/ready or clears their provenance. The failure
 * history stays, so the retry budgets keep counting.
 */
export function pendingRegisterUpsertStatement(
  orm: ReturnType<typeof drizzle>,
  values: typeof benchmarkProfiles.$inferInsert
) {
  return orm
    .insert(benchmarkProfiles)
    .values(values)
    .onConflictDoUpdate({
      target: [...PROFILE_PK_TARGET],
      set: {
        status: 'pending',
        run_id: null,
        failure_reason: null,
        retry_after: null,
        requested_at: values.requested_at,
        updated_at: values.updated_at,
        completed_at: null,
      },
      where: and(
        inArray(benchmarkProfiles.status, ['failed', 'unavailable']),
        noLiveBenchmarkChunks({
          router: values.router ?? 'efficient',
          model: values.model,
          variant: values.variant ?? '',
          engineIdentity: values.engine_identity,
          repetitions: values.repetitions,
        })
      ),
    });
}

/**
 * Status-lookup free re-admission: insert if absent; on conflict with a
 * concurrently created current row, do nothing (never clobber).
 */
export function pendingStatusInsertStatement(
  orm: ReturnType<typeof drizzle>,
  values: typeof benchmarkProfiles.$inferInsert
) {
  return orm
    .insert(benchmarkProfiles)
    .values(values)
    .onConflictDoNothing({
      target: [...PROFILE_PK_TARGET],
    });
}

export type ChargedEventInsertValues = {
  owner_type: string;
  owner_id: string;
  router: AutoRouter;
  model: string;
  variant: string;
  engine_identity: string;
  repetitions: number;
  admitted_at: string;
};

/**
 * Charged ledger insert guarded inside the batch: write once per model when any
 * requested charged pair can transition to pending. Events precede upserts so
 * SQLite writer serialization makes concurrent admissions observe committed rows.
 *
 * Drizzle's insert().select always emits the full table column list including
 * autoincrement `id`, so the SELECT must provide 9 expressions (NULL AS id)
 * or SQLite/D1 rejects with "8 values for 9 columns".
 */
export function chargedEventInsertStatement(
  orm: ReturnType<typeof drizzle>,
  values: ChargedEventInsertValues,
  eligiblePairs: readonly BenchmarkPair[] = [
    { model: values.model, variant: variantFromStorage(values.variant) },
  ]
) {
  const eligible = eligiblePairs
    .filter(pair => pair.model === values.model)
    .map(pair => {
      const variant = variantToStorage(pair.variant);
      return sql`(
        NOT EXISTS (
          SELECT 1 FROM ${benchmarkProfiles}
          WHERE ${benchmarkProfiles.model} = ${values.model}
            AND ${benchmarkProfiles.router} = ${values.router}
            AND ${benchmarkProfiles.variant} = ${variant}
            AND ${benchmarkProfiles.engine_identity} = ${values.engine_identity}
            AND ${benchmarkProfiles.repetitions} = ${values.repetitions}
            AND ${benchmarkProfiles.status} IN ('pending', 'running', 'ready')
        )
        AND ${noLiveBenchmarkChunks({
          router: values.router,
          model: values.model,
          variant,
          engineIdentity: values.engine_identity,
          repetitions: values.repetitions,
        })}
      )`;
    });
  // __stmt tags the batch item for the in-memory test stand-in; real D1
  // executes the SELECT...WHERE NOT EXISTS guard. Literal SELECT (no FROM)
  // is expressed as SQL because drizzle's typed select builder requires .from().
  return Object.assign(
    orm.insert(profileRequestEvents).select(sql`
      SELECT
        NULL AS id,
        ${values.owner_type} AS owner_type,
        ${values.owner_id} AS owner_id,
        ${values.router} AS router,
        ${values.model} AS model,
        ${values.variant} AS variant,
        ${values.engine_identity} AS engine_identity,
        ${values.repetitions} AS repetitions,
        ${values.admitted_at} AS admitted_at
      WHERE ${or(...eligible) ?? sql`0`}
    `),
    {
      __stmt: {
        kind: 'event' as const,
        guarded: true as const,
        values: {
          owner_type: values.owner_type,
          owner_id: values.owner_id,
          router: values.router,
          model: values.model,
          variant: values.variant,
          engine_identity: values.engine_identity,
          repetitions: values.repetitions,
          admitted_at: values.admitted_at,
        },
      },
    }
  );
}

type AdmissionQuotaScope = {
  ownerType: ProfileOwnerType;
  ownerId: string;
  router: AutoRouter;
  windowStartIso: string;
};

/**
 * Last statement of a charged admission batch. SQLite has no RAISE outside triggers, so
 * it fails the batch with a NOT NULL violation when the batch's own events pushed the
 * rolling count over the limit; D1 then rolls back every write of that batch. Writer
 * serialization makes concurrent admissions count each other's committed events.
 */
function admissionQuotaGuardStatement(orm: DrizzleD1Database, scope: AdmissionQuotaScope) {
  return Object.assign(
    orm.insert(profileRequestEvents).select(sql`
      SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      WHERE (
        SELECT COUNT(*) FROM ${profileRequestEvents}
        WHERE ${profileRequestEvents.owner_type} = ${scope.ownerType}
          AND ${profileRequestEvents.owner_id} = ${scope.ownerId}
          AND ${profileRequestEvents.router} = ${scope.router}
          AND ${profileRequestEvents.admitted_at} >= ${scope.windowStartIso}
      ) > ${PROFILE_ADMISSION_LIMIT}
    `),
    { __stmt: { kind: 'quota_guard' as const } }
  );
}

function recentAdmissionEvents(orm: DrizzleD1Database, scope: AdmissionQuotaScope) {
  return orm
    .select()
    .from(profileRequestEvents)
    .where(
      and(
        eq(profileRequestEvents.owner_type, scope.ownerType),
        eq(profileRequestEvents.owner_id, scope.ownerId),
        eq(profileRequestEvents.router, scope.router),
        gte(profileRequestEvents.admitted_at, scope.windowStartIso)
      )
    )
    .orderBy(asc(profileRequestEvents.admitted_at));
}

function profileQuotaExceeded(
  recentEvents: ReadonlyArray<{ admitted_at: string }>,
  now: Date
): ProfileQuotaExceededError {
  const retryAt = computeQuotaRetryAt(
    recentEvents[0]?.admitted_at ?? now.toISOString(),
    now.getTime()
  );
  return new ProfileQuotaExceededError({
    error: `Profile benchmark request limit reached. New benchmarks can be requested after ${retryAt}.`,
    retryAt,
  });
}

export type RegisterProfilesInput = {
  ownerType: ProfileOwnerType;
  ownerId: string;
  /** Every expanded (model, variant) pair of the owner's pool models. */
  pairs: readonly BenchmarkPair[];
  /** Subset of `pairs` the owner explicitly retries after a terminal failure. */
  retryPairs?: readonly BenchmarkPair[];
  /** Injectable clock for tests. */
  now?: Date;
};

/**
 * Atomically admit missing/stale/retried Benchmark profiles for an owner.
 * All-or-nothing: either every charged admission + upsert commits in one
 * `db.batch`, or a 429 quota result writes nothing.
 */
export async function registerProfiles(
  db: D1Database,
  config: PolicySettingSource,
  input: RegisterProfilesInput
): Promise<BenchmarkProfileStatusesResponse> {
  assertUniquePairs(input.pairs);
  const current = currentProfileContextFromConfig(config);
  const router = current.router ?? 'efficient';
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const windowStartIso = new Date(now.getTime() - PROFILE_ADMISSION_WINDOW_MS).toISOString();

  const wanted = new Set(input.pairs.map(benchmarkPairKey));
  const retryKeys = new Set<string>();
  for (const pair of input.retryPairs ?? []) {
    const key = benchmarkPairKey(pair);
    if (!wanted.has(key)) throw new ProfileValidationError('retryPairs must be a subset of pairs');
    if (retryKeys.has(key)) throw new ProfileValidationError(`Duplicate retry pair: ${key}`);
    retryKeys.add(key);
  }
  const orm = drizzle(db);
  const quotaScope: AdmissionQuotaScope = {
    ownerType: input.ownerType,
    ownerId: input.ownerId,
    router,
    windowStartIso,
  };
  const [preReadProfileRows, recentEvents] = await orm.batch([
    admissionReadStatement(orm, router, current, input.pairs),
    recentAdmissionEvents(orm, quotaScope),
  ]);
  const { byEntry, historyKeys } = groupProfileReadRows(preReadProfileRows as ProfileReadRow[]);

  type PlanItem = {
    entry: BenchmarkPair;
    classification: AdmissionClass;
  };
  const plan: PlanItem[] = input.pairs.map(entry => ({
    entry,
    classification: classifyProfileAdmission(
      byEntry.get(benchmarkPairKey(entry)) ?? [],
      current,
      entry,
      retryKeys.has(benchmarkPairKey(entry)),
      historyKeys.has(benchmarkPairKey(entry))
    ),
  }));

  const chargedAdmissions = plan.filter(
    p => p.classification.kind === 'admit' && p.classification.charged
  );
  const freeAdmissions = plan.filter(
    p => p.classification.kind === 'admit' && !p.classification.charged
  );
  const chargedModels = new Map<string, BenchmarkPair[]>();
  for (const item of chargedAdmissions) {
    const pairs = chargedModels.get(item.entry.model);
    if (pairs) pairs.push(item.entry);
    else chargedModels.set(item.entry.model, [item.entry]);
  }

  if (recentEvents.length + chargedModels.size > PROFILE_ADMISSION_LIMIT) {
    throw profileQuotaExceeded(recentEvents, now);
  }

  const admissions = [...chargedAdmissions, ...freeAdmissions];
  {
    const stmts: BatchItem<'sqlite'>[] = [];

    // Events precede upserts so eligibility is checked against pre-batch state.
    for (const [model, pairs] of chargedModels) {
      stmts.push(
        chargedEventInsertStatement(
          orm,
          {
            owner_type: input.ownerType,
            owner_id: input.ownerId,
            router,
            model,
            variant: variantToStorage(pairs[0]?.variant),
            engine_identity: current.engineIdentity,
            repetitions: current.repetitions,
            admitted_at: nowIso,
          },
          pairs
        )
      );
    }

    for (const item of admissions) {
      stmts.push(
        pendingRegisterUpsertStatement(orm, buildPendingUpsertValues(item.entry, current, nowIso))
      );
    }

    // Runs for reported pairs too, so an existing platform row records that
    // an owner wants it.
    stmts.push(claimUserRequestedStatement(orm, input.pairs, current, nowIso));

    if (chargedModels.size > 0) {
      stmts.push(admissionQuotaGuardStatement(orm, quotaScope));
    }

    if (admissions.length > 0) {
      stmts.push(
        currentProfileRowsForPairsStatement(
          orm,
          router,
          current,
          admissions.map(a => a.entry)
        )
      );
    }

    let batchResults: readonly unknown[][];
    try {
      batchResults = await orm.batch(stmts as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]);
    } catch (error) {
      if (chargedModels.size === 0) throw error;
      const committedEvents = await recentAdmissionEvents(orm, quotaScope);
      if (committedEvents.length + chargedModels.size > PROFILE_ADMISSION_LIMIT) {
        throw profileQuotaExceeded(committedEvents, now);
      }
      throw error;
    }

    // Derive reported statuses for admitted entries from post-batch rows so a
    // guard-blocked concurrent admit reports the true current status.
    const postRows =
      admissions.length > 0 ? (batchResults[batchResults.length - 1] as ProfileRow[]) : [];
    const postByEntry = groupRowsByEntry(postRows);

    const statuses: BenchmarkProfileEntryStatus[] = plan.map(({ entry, classification }) => {
      if (classification.kind === 'admit') {
        const currentRow = (postByEntry.get(benchmarkPairKey(entry)) ?? []).find(row =>
          isCurrentBenchmarkProfile(row, current, entry)
        );
        if (currentRow) return statusFromRow(entry, currentRow);
        return pendingStatus(entry);
      }
      return {
        entry,
        status: classification.status,
        failureReason:
          classification.status === 'failed'
            ? boundFailureReason(classification.failureReason)
            : null,
        ...(classification.failure ? { failure: classification.failure } : {}),
      };
    });

    return { statuses };
  }
}

export type LookupProfileStatusesInput = {
  pairs: readonly BenchmarkPair[];
  /** Injectable clock for tests. */
  now?: Date;
};

/**
 * Status lookup for up to MAX_POOL_ENTRIES exact pairs.
 * - current row → its status, except a permanent sibling at another repetition count
 *   overrides a pending/failed current row (or supplies the verdict when it is missing)
 * - stale only → free pending insert (no request event; on-conflict do nothing)
 *   + report the actual post-batch current status
 * - missing → failed with missing message; never admits from a read path
 */
export async function lookupProfileStatuses(
  db: D1Database,
  config: PolicySettingSource,
  input: LookupProfileStatusesInput
): Promise<BenchmarkProfileStatusesResponse> {
  assertUniquePairs(input.pairs);
  const current = currentProfileContextFromConfig(config);
  const router = current.router ?? 'efficient';
  const nowIso = (input.now ?? new Date()).toISOString();

  const orm = drizzle(db);
  const preReadRows = await statusReadStatement(orm, router, current, input.pairs);
  const { byEntry, historyKeys } = groupProfileReadRows(preReadRows as ProfileReadRow[]);

  const staleToAdmit: BenchmarkPair[] = [];
  /** Parallel to input.entries: pre-resolved status, or null when stale-admit pending. */
  const preStatuses: Array<BenchmarkProfileEntryStatus | null> = [];

  for (const entry of input.pairs) {
    const rows = byEntry.get(benchmarkPairKey(entry)) ?? [];
    const currentRow = rows.find(row => isCurrentBenchmarkProfile(row, current, entry));
    const permanentVerdict = permanentPairVerdictRow(rows, current, entry);
    if (
      currentRow &&
      (permanentVerdict === undefined || !permanentVerdictOverridesCurrentRow(currentRow))
    ) {
      preStatuses.push(statusFromRow(entry, currentRow));
      continue;
    }
    if (permanentVerdict) {
      preStatuses.push(statusFromRow(entry, permanentVerdict));
      continue;
    }
    if (rows.length > 0 || historyKeys.has(benchmarkPairKey(entry))) {
      staleToAdmit.push(entry);
      preStatuses.push(null);
      continue;
    }
    preStatuses.push(missingStatus(entry));
  }

  let postRows: ProfileRow[] = [];
  if (staleToAdmit.length > 0) {
    const stmts: BatchItem<'sqlite'>[] = staleToAdmit.map(entry =>
      pendingStatusInsertStatement(orm, buildPendingUpsertValues(entry, current, nowIso))
    );
    stmts.push(currentProfileRowsForPairsStatement(orm, router, current, staleToAdmit));
    const batchResults = await orm.batch(stmts as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]);
    postRows = batchResults[batchResults.length - 1] as ProfileRow[];
  }
  const postByEntry = groupRowsByEntry(postRows);

  const statuses: BenchmarkProfileEntryStatus[] = input.pairs.map((entry, i) => {
    const pre = preStatuses[i];
    if (pre) return pre;
    const currentRow = (postByEntry.get(benchmarkPairKey(entry)) ?? []).find(row =>
      isCurrentBenchmarkProfile(row, current, entry)
    );
    if (currentRow) return statusFromRow(entry, currentRow);
    return pendingStatus(entry);
  });

  return { statuses };
}
