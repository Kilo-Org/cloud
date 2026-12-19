import {
  customRouterCandidateModel,
  customRouterEntryKey,
  type AutoRouter,
  type BenchmarkModelSummary,
  type CustomRouterEntryRef,
  type OwnerType,
} from '@kilocode/auto-routing-contracts';
import { and, eq, getTableColumns, inArray, lt, lte, not, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import {
  clientCaseGradingClaims,
  clientCaseResults,
  clientProfiles,
  type ClientProfileStatus,
} from './db-schema';
import { isProbeCase } from './datasets/probe-cases';
import { CLIENT_EVAL_REVISION, deciderCasesForRouter } from './measurement-revision';
import { variantFromStorage, variantToStorage } from './reasoning-effort';
import type { OfflineSweep } from './scoreboard/schema';

export type ClientProfileRow = typeof clientProfiles.$inferSelect;
export type ClientCaseResultRow = typeof clientCaseResults.$inferSelect;

export type ClientProfileOwner = { ownerType: OwnerType; ownerId: string };

export type ClientProfileIdentity = ClientProfileOwner & {
  router: AutoRouter;
  entry: CustomRouterEntryRef;
  variant: string | null;
  engineIdentity: string;
  repetitions: number;
};

export const CLIENT_PROFILE_ALL_FAILED_REASON =
  'Every uploaded case failed or timed out; check the model in the CLI and run the eval again.';

const ID_BATCH_SIZE = 90;
const ROLLUP_UPDATE_BATCH_SIZE = 40;

export function clientPairKey(entry: CustomRouterEntryRef, variant: string | null): string {
  return JSON.stringify([customRouterEntryKey(entry), variant]);
}

export function clientProfileEntry(
  row: Pick<ClientProfileRow, 'entry_kind' | 'provider' | 'model'>
): CustomRouterEntryRef {
  return row.entry_kind === 'client'
    ? { kind: 'client', provider: row.provider, model: row.model }
    : { kind: 'gateway', model: row.model };
}

export function clientProfilePairKey(row: ClientProfileRow): string {
  return clientPairKey(clientProfileEntry(row), variantFromStorage(row.variant));
}

export function isCurrentClientProfile(
  row: Pick<ClientProfileRow, 'engine_identity' | 'repetitions'>,
  current: { engineIdentity: string; repetitions: number }
): boolean {
  return row.engine_identity === current.engineIdentity && row.repetitions === current.repetitions;
}

function identityColumns(identity: ClientProfileIdentity) {
  return {
    owner_type: identity.ownerType,
    owner_id: identity.ownerId,
    router: identity.router,
    entry_kind: identity.entry.kind,
    provider: identity.entry.kind === 'client' ? identity.entry.provider : '',
    model: identity.entry.model,
    variant: variantToStorage(identity.variant),
    engine_identity: identity.engineIdentity,
    repetitions: identity.repetitions,
  };
}

// A materialized non-empty rollup always stores `p50_latency_ms` and results, while uploads
// and deletes clear `p50_latency_ms`. A profile is dirty while its rollup looks empty and it
// has stored cases or a stale non-empty rollup; a materialized empty profile stores zero
// results and no cases, so it stays clean and is not rescanned on every read.
const clientProfileIsDirty =
  sql<boolean>`((${clientProfiles.p50_latency_ms} IS NULL OR ${clientProfiles.results} = 0) AND (${clientProfiles.results} > 0 OR EXISTS (SELECT 1 FROM ${clientCaseResults} WHERE ${clientCaseResults.profile_id} = ${clientProfiles.id})))`.mapWith(
    Boolean
  );

type OwnerClientProfileState = {
  rows: ClientProfileRow[];
  dirty: ClientProfileRow[];
};

function ownerClientProfileWhere(owner: ClientProfileOwner, router: AutoRouter) {
  return and(
    eq(clientProfiles.owner_type, owner.ownerType),
    eq(clientProfiles.owner_id, owner.ownerId),
    eq(clientProfiles.router, router)
  );
}

/** Read-only profile listing; rollups are materialized or overlaid explicitly by callers. */
export async function listOwnerClientProfiles(
  db: D1Database,
  owner: ClientProfileOwner,
  router: AutoRouter
): Promise<ClientProfileRow[]> {
  return drizzle(db).select().from(clientProfiles).where(ownerClientProfileWhere(owner, router));
}

async function listOwnerClientProfilesState(
  db: D1Database,
  owner: ClientProfileOwner,
  router: AutoRouter
): Promise<OwnerClientProfileState> {
  const selected = await drizzle(db)
    .select({ ...getTableColumns(clientProfiles), dirty: clientProfileIsDirty })
    .from(clientProfiles)
    .where(ownerClientProfileWhere(owner, router));
  const rows: ClientProfileRow[] = [];
  const dirty: ClientProfileRow[] = [];
  for (const { dirty: isDirty, ...row } of selected) {
    rows.push(row);
    if (isDirty) dirty.push(row);
  }
  return { rows, dirty };
}

type ComputedClientProfileRollup = {
  cases: GradedClientCase[];
  rollup: ClientProfileRollup;
};

async function computeDirtyClientProfileRollups(
  db: D1Database,
  dirty: readonly ClientProfileRow[]
): Promise<Map<string, ComputedClientProfileRollup>> {
  const computed = new Map<string, ComputedClientProfileRollup>();
  if (dirty.length === 0) return computed;

  const casesByProfile = new Map<string, GradedClientCase[]>();
  for (const row of await listGradedClientCases(
    db,
    dirty.map(profile => profile.id)
  )) {
    const cases = casesByProfile.get(row.profile_id);
    if (cases) cases.push(row);
    else casesByProfile.set(row.profile_id, [row]);
  }
  for (const profile of dirty) {
    const cases = casesByProfile.get(profile.id) ?? [];
    computed.set(profile.id, {
      cases,
      rollup: rollUpClientCases(profile, cases, plannedClientResults(profile)),
    });
  }
  return computed;
}

function withComputedRollup(
  row: ClientProfileRow,
  computed: ComputedClientProfileRollup | undefined
): ClientProfileRow {
  return computed ? { ...row, ...computed.rollup } : row;
}

/** Read-only listing whose returned rows include rollups for un-materialized profiles. */
export async function listOwnerClientProfilesWithRollups(
  db: D1Database,
  owner: ClientProfileOwner,
  router: AutoRouter
): Promise<ClientProfileRow[]> {
  const { rows, dirty } = await listOwnerClientProfilesState(db, owner, router);
  const computed = await computeDirtyClientProfileRollups(db, dirty);
  if (computed.size === 0) return rows;
  return rows.map(row => withComputedRollup(row, computed.get(row.id)));
}

async function materializeClientProfiles(
  db: D1Database,
  rows: readonly ClientProfileRow[],
  dirty: readonly ClientProfileRow[]
): Promise<ClientProfileRow[]> {
  const computed = await computeDirtyClientProfileRollups(db, dirty);
  if (computed.size === 0) return [...rows];

  const orm = drizzle(db);
  const statements = dirty.flatMap(profile => {
    const entry = computed.get(profile.id);
    return entry ? [rollupUpdateStatement(orm, profile, entry.cases, entry.rollup)] : [];
  });
  for (let index = 0; index < statements.length; index += ROLLUP_UPDATE_BATCH_SIZE) {
    const chunk = statements.slice(index, index + ROLLUP_UPDATE_BATCH_SIZE);
    await orm.batch(chunk as [(typeof chunk)[number], ...(typeof chunk)[number][]]);
  }
  return rows.map(row => withComputedRollup(row, computed.get(row.id)));
}

/** Materialize every dirty profile of one owner/router and return the current rows. */
export async function materializeOwnerClientProfiles(
  db: D1Database,
  owner: ClientProfileOwner,
  router: AutoRouter
): Promise<ClientProfileRow[]> {
  const { rows, dirty } = await listOwnerClientProfilesState(db, owner, router);
  return materializeClientProfiles(db, rows, dirty);
}

export function groupClientProfilesByPair(
  rows: readonly ClientProfileRow[]
): Map<string, ClientProfileRow[]> {
  const byPair = new Map<string, ClientProfileRow[]>();
  for (const row of rows) {
    const key = clientProfilePairKey(row);
    const list = byPair.get(key);
    if (list) list.push(row);
    else byPair.set(key, [row]);
  }
  return byPair;
}

export async function ensureClientProfile(
  db: D1Database,
  identity: ClientProfileIdentity,
  nowIso: string
): Promise<ClientProfileRow> {
  const orm = drizzle(db);
  const columns = identityColumns(identity);
  // Select first so the common existing-profile path is a single read: an upsert would
  // write a row (even when it sets updated_at to itself) on every eval result upload.
  const [existing] = await orm
    .select()
    .from(clientProfiles)
    .where(
      and(
        eq(clientProfiles.owner_type, columns.owner_type),
        eq(clientProfiles.owner_id, columns.owner_id),
        eq(clientProfiles.router, columns.router),
        eq(clientProfiles.entry_kind, columns.entry_kind),
        eq(clientProfiles.provider, columns.provider),
        eq(clientProfiles.model, columns.model),
        eq(clientProfiles.variant, columns.variant),
        eq(clientProfiles.engine_identity, columns.engine_identity),
        eq(clientProfiles.repetitions, columns.repetitions)
      )
    )
    .limit(1);
  if (existing) return existing;
  // A concurrent insert between the read and this write is resolved by the upsert.
  const [row] = await orm
    .insert(clientProfiles)
    .values({
      id: crypto.randomUUID(),
      ...columns,
      status: 'pending',
      created_at: nowIso,
      updated_at: nowIso,
    })
    .onConflictDoUpdate({
      target: [
        clientProfiles.owner_type,
        clientProfiles.owner_id,
        clientProfiles.router,
        clientProfiles.entry_kind,
        clientProfiles.provider,
        clientProfiles.model,
        clientProfiles.variant,
        clientProfiles.engine_identity,
        clientProfiles.repetitions,
      ],
      set: { updated_at: clientProfiles.updated_at },
    })
    .returning();
  if (!row) throw new Error('client profile was not persisted');
  return row;
}

const ranSuccessfully = sql`(${clientCaseResults.exit_code} IS NOT NULL AND ${clientCaseResults.exit_code} = 0 AND ${clientCaseResults.timed_out} = 0 AND ${clientCaseResults.output} <> '')`;

export async function getClientCase(
  db: D1Database,
  key: { profileId: string; caseId: string; rep: number }
): Promise<{
  score: number;
  ran: boolean;
  revision: number;
  pendingGraderUsage: string | null;
} | null> {
  const [row] = await drizzle(db)
    .select({
      score: clientCaseResults.score,
      ran: sql`${ranSuccessfully}`.mapWith(Boolean),
      revision: clientCaseResults.revision,
      pendingGraderUsage: clientCaseResults.pending_grader_usage,
    })
    .from(clientCaseResults)
    .where(
      and(
        eq(clientCaseResults.profile_id, key.profileId),
        eq(clientCaseResults.case_id, key.caseId),
        eq(clientCaseResults.rep, key.rep)
      )
    );
  return row
    ? {
        score: row.score,
        ran: row.ran,
        revision: row.revision,
        pendingGraderUsage: row.pendingGraderUsage,
      }
    : null;
}

/**
 * Store an upload under the profile's next upload revision, replacing a stored case that
 * did not run. Returns the stored revision, or null when a case that ran is already
 * stored, for example by a concurrent upload.
 */
export async function saveClientCaseResult(
  db: D1Database,
  row: Omit<ClientCaseResultRow, 'revision'>
): Promise<number | null> {
  const orm = drizzle(db);
  const [, stored] = await orm.batch([
    orm
      .update(clientProfiles)
      .set({
        upload_seq: sql`${clientProfiles.upload_seq} + 1`,
        p50_latency_ms: null,
        updated_at: row.uploaded_at,
      })
      .where(eq(clientProfiles.id, row.profile_id)),
    orm
      .insert(clientCaseResults)
      .values({
        ...row,
        revision: sql`(SELECT ${clientProfiles.upload_seq} FROM ${clientProfiles} WHERE ${clientProfiles.id} = ${row.profile_id})`,
      })
      .onConflictDoUpdate({
        target: [clientCaseResults.profile_id, clientCaseResults.case_id, clientCaseResults.rep],
        set: {
          route_key: row.route_key,
          output: row.output,
          cost_usd: row.cost_usd,
          duration_ms: row.duration_ms,
          exit_code: row.exit_code,
          timed_out: row.timed_out,
          score: row.score,
          grader_cost_usd: row.grader_cost_usd,
          pending_grader_usage: row.pending_grader_usage,
          uploaded_at: row.uploaded_at,
          revision: sql`excluded.revision`,
        },
        setWhere: not(ranSuccessfully),
      })
      .returning({ revision: clientCaseResults.revision }),
  ]);
  return stored[0]?.revision ?? null;
}

// A judged grading call is paid for, so one case identity admits one of them at a time. The
// lease outlives the judge request (8 s) and the writes that follow it; a holder that vanishes
// leaves a claim the next upload takes over.
export const CLIENT_GRADING_LEASE_MS = 60_000;
export const MAX_CLIENT_GRADING_ATTEMPTS = 3;
// Failed attempts older than this window do not count against the budget, so an upstream
// outage or a vanished holder cannot permanently wedge a case.
export const CLIENT_GRADING_ATTEMPT_WINDOW_MS = 5 * 60_000;

type ClientCaseGradingKey = { profileId: string; caseId: string; rep: number };

export type ClientCaseGradingClaim = 'claimed' | 'busy' | 'exhausted';

/**
 * Take the grading claim for one case identity. Returns whether this call holds the claim, or
 * that another request holds a live lease, or that the case used every allowed attempt within
 * the attempt window. The caller re-reads the stored case after winning, because a grading
 * that finished just before the claim leaves a result to return.
 */
export async function claimClientCaseGrading(
  db: D1Database,
  key: ClientCaseGradingKey,
  token: string,
  nowIso: string,
  nowMs: number
): Promise<ClientCaseGradingClaim> {
  const lease = { token, lease_until: nowMs + CLIENT_GRADING_LEASE_MS, created_at: nowIso };
  const attemptWindowStart = nowMs - CLIENT_GRADING_ATTEMPT_WINDOW_MS;
  const orm = drizzle(db);
  const [claimed] = await orm
    .insert(clientCaseGradingClaims)
    .values({ profile_id: key.profileId, case_id: key.caseId, rep: key.rep, attempts: 1, ...lease })
    .onConflictDoUpdate({
      target: [
        clientCaseGradingClaims.profile_id,
        clientCaseGradingClaims.case_id,
        clientCaseGradingClaims.rep,
      ],
      set: {
        ...lease,
        attempts: sql`CASE WHEN ${clientCaseGradingClaims.lease_until} <= ${attemptWindowStart} THEN 1 ELSE ${clientCaseGradingClaims.attempts} + 1 END`,
      },
      setWhere: and(
        lte(clientCaseGradingClaims.lease_until, nowMs),
        or(
          lt(clientCaseGradingClaims.attempts, MAX_CLIENT_GRADING_ATTEMPTS),
          lte(clientCaseGradingClaims.lease_until, attemptWindowStart)
        )
      ),
    })
    .returning({ token: clientCaseGradingClaims.token });
  if (claimed?.token === token) return 'claimed';

  const [row] = await orm
    .select({
      attempts: clientCaseGradingClaims.attempts,
      lease_until: clientCaseGradingClaims.lease_until,
    })
    .from(clientCaseGradingClaims)
    .where(
      and(
        eq(clientCaseGradingClaims.profile_id, key.profileId),
        eq(clientCaseGradingClaims.case_id, key.caseId),
        eq(clientCaseGradingClaims.rep, key.rep)
      )
    );
  if (
    row &&
    row.attempts >= MAX_CLIENT_GRADING_ATTEMPTS &&
    row.lease_until <= nowMs &&
    row.lease_until > attemptWindowStart
  ) {
    return 'exhausted';
  }
  return 'busy';
}

/** Release the grading claim this token holds; another holder's claim stays untouched. */
export async function releaseClientCaseGrading(
  db: D1Database,
  key: ClientCaseGradingKey,
  token: string
): Promise<void> {
  await drizzle(db)
    .delete(clientCaseGradingClaims)
    .where(
      and(
        eq(clientCaseGradingClaims.profile_id, key.profileId),
        eq(clientCaseGradingClaims.case_id, key.caseId),
        eq(clientCaseGradingClaims.rep, key.rep),
        eq(clientCaseGradingClaims.token, token)
      )
    );
}

/**
 * Expire this token's lease after a failed or unbilled grading while keeping its counted
 * attempt, so the next upload may retry until the attempt budget is exhausted.
 */
export async function releaseFailedClientCaseGrading(
  db: D1Database,
  key: ClientCaseGradingKey,
  token: string,
  nowMs: number
): Promise<void> {
  await drizzle(db)
    .update(clientCaseGradingClaims)
    .set({ lease_until: nowMs })
    .where(
      and(
        eq(clientCaseGradingClaims.profile_id, key.profileId),
        eq(clientCaseGradingClaims.case_id, key.caseId),
        eq(clientCaseGradingClaims.rep, key.rep),
        eq(clientCaseGradingClaims.token, token)
      )
    );
}

/** Remove one upload, matched by its revision, after its grading could not be billed. */
export async function deleteClientCaseUpload(
  db: D1Database,
  key: { profileId: string; caseId: string; rep: number; revision: number }
): Promise<void> {
  const orm = drizzle(db);
  // Clear the rollup freshness marker only when this revision is actually deleted, so a
  // losing delete cannot invalidate a rollup of the stored upload.
  const matchingUpload = sql`EXISTS (SELECT 1 FROM ${clientCaseResults} WHERE ${clientCaseResults.profile_id} = ${key.profileId} AND ${clientCaseResults.case_id} = ${key.caseId} AND ${clientCaseResults.rep} = ${key.rep} AND ${clientCaseResults.revision} = ${key.revision})`;
  await orm.batch([
    orm
      .update(clientProfiles)
      .set({ p50_latency_ms: null })
      .where(and(eq(clientProfiles.id, key.profileId), matchingUpload)),
    orm.delete(clientCaseResults).where(clientCaseUploadWhere(key)),
  ]);
}

/** Mark one upload's grader usage as acknowledged by the usage writer. */
export async function clearPendingGraderUsage(
  db: D1Database,
  key: { profileId: string; caseId: string; rep: number; revision: number }
): Promise<void> {
  await drizzle(db)
    .update(clientCaseResults)
    .set({ pending_grader_usage: null })
    .where(clientCaseUploadWhere(key));
}

function clientCaseUploadWhere(key: {
  profileId: string;
  caseId: string;
  rep: number;
  revision: number;
}) {
  return and(
    eq(clientCaseResults.profile_id, key.profileId),
    eq(clientCaseResults.case_id, key.caseId),
    eq(clientCaseResults.rep, key.rep),
    eq(clientCaseResults.revision, key.revision)
  );
}

/** `${caseId}\0${rep}` keys of cases that ran, per profile id. */
export async function listClientCaseKeys(
  db: D1Database,
  profileIds: readonly string[]
): Promise<Map<string, Set<string>>> {
  const keys = new Map<string, Set<string>>();
  const orm = drizzle(db);
  for (let offset = 0; offset < profileIds.length; offset += ID_BATCH_SIZE) {
    const rows = await orm
      .select({
        profileId: clientCaseResults.profile_id,
        caseId: clientCaseResults.case_id,
        rep: clientCaseResults.rep,
      })
      .from(clientCaseResults)
      .where(
        and(
          inArray(clientCaseResults.profile_id, profileIds.slice(offset, offset + ID_BATCH_SIZE)),
          ranSuccessfully
        )
      );
    for (const row of rows) {
      const set = keys.get(row.profileId) ?? new Set<string>();
      set.add(clientCaseKey(row.caseId, row.rep));
      keys.set(row.profileId, set);
    }
  }
  return keys;
}

export function clientCaseKey(caseId: string, rep: number): string {
  return `${caseId}\0${rep}`;
}

type GradedClientCase = Omit<ClientCaseResultRow, 'output' | 'pending_grader_usage'>;

async function listGradedClientCases(
  db: D1Database,
  profileIds: readonly string[]
): Promise<GradedClientCase[]> {
  const orm = drizzle(db);
  const rows: GradedClientCase[] = [];
  for (let offset = 0; offset < profileIds.length; offset += ID_BATCH_SIZE) {
    rows.push(
      ...(await orm
        .select({
          profile_id: clientCaseResults.profile_id,
          case_id: clientCaseResults.case_id,
          rep: clientCaseResults.rep,
          route_key: clientCaseResults.route_key,
          cost_usd: clientCaseResults.cost_usd,
          duration_ms: clientCaseResults.duration_ms,
          exit_code: clientCaseResults.exit_code,
          timed_out: clientCaseResults.timed_out,
          score: clientCaseResults.score,
          grader_cost_usd: clientCaseResults.grader_cost_usd,
          uploaded_at: clientCaseResults.uploaded_at,
          revision: clientCaseResults.revision,
        })
        .from(clientCaseResults)
        .where(
          inArray(clientCaseResults.profile_id, profileIds.slice(offset, offset + ID_BATCH_SIZE))
        ))
    );
  }
  return rows;
}

function caseError(row: Pick<GradedClientCase, 'exit_code' | 'timed_out'>): string | null {
  if (row.timed_out) return 'timed out';
  return row.exit_code === 0 ? null : `exit code ${row.exit_code ?? 'none'}`;
}

export type ClientProfileRollup = Pick<
  ClientProfileRow,
  | 'status'
  | 'failure_reason'
  | 'results'
  | 'accuracy'
  | 'errors'
  | 'timeouts'
  | 'avg_cost_usd'
  | 'p50_latency_ms'
  | 'p95_latency_ms'
  | 'route_summaries'
>;

type RollupGroup = {
  count: number;
  scoreSum: number;
  costSum: number;
  costCount: number;
  latencySum: number;
  errors: number;
  timeouts: number;
  latencies: number[];
};

function emptyRollupGroup(): RollupGroup {
  return {
    count: 0,
    scoreSum: 0,
    costSum: 0,
    costCount: 0,
    latencySum: 0,
    errors: 0,
    timeouts: 0,
    latencies: [],
  };
}

function addToRollupGroup(group: RollupGroup, row: GradedClientCase, error: string | null): void {
  group.count += 1;
  group.scoreSum += row.score;
  if (row.cost_usd !== null) {
    group.costSum += row.cost_usd;
    group.costCount += 1;
  }
  group.latencySum += row.duration_ms;
  if (error !== null) group.errors += 1;
  if (row.timed_out) group.timeouts += 1;
  group.latencies.push(row.duration_ms);
}

function summarizeRollupGroup(
  group: RollupGroup,
  model: string,
  variant: string | null,
  routeKey: string
): BenchmarkModelSummary {
  const latencies = group.latencies.toSorted((a, b) => a - b);
  const p95LatencyMs =
    latencies.length > 0
      ? (latencies[Math.min(latencies.length - 1, Math.ceil(0.95 * latencies.length) - 1)] ?? null)
      : null;
  return {
    model,
    variant,
    routeKey: routeKey as BenchmarkModelSummary['routeKey'],
    accuracy: Number((group.scoreSum / group.count).toFixed(4)),
    avgCostUsd: group.costCount ? Number((group.costSum / group.costCount).toFixed(8)) : null,
    avgInputTokens: null,
    avgCachedInputTokens: null,
    avgOutputTokens: null,
    avgReasoningTokens: null,
    avgLatencyMs: Math.round(group.latencySum / group.count),
    p50LatencyMs: latencies[Math.floor(latencies.length / 2)] ?? null,
    p95LatencyMs,
    cases: group.count,
    costedCases: group.costCount,
    errors: group.errors,
    timeouts: group.timeouts,
    routeAccuracy: null,
  };
}

function plannedClientResults(profile: Pick<ClientProfileRow, 'router' | 'repetitions'>): number {
  return (
    deciderCasesForRouter(profile.router, CLIENT_EVAL_REVISION).filter(
      benchCase => !isProbeCase(benchCase)
    ).length * profile.repetitions
  );
}

function rollupUpdateStatement(
  orm: ReturnType<typeof drizzle>,
  profile: ClientProfileRow,
  cases: readonly GradedClientCase[],
  rollup: ClientProfileRollup,
  options: { updatedAt?: string } = {}
) {
  let revisionSum = 0;
  let revisionMax = 0;
  for (const row of cases) {
    revisionSum += row.revision;
    if (row.revision > revisionMax) revisionMax = row.revision;
  }
  const fingerprint = `${cases.length}:${revisionSum}:${revisionMax}`;
  return orm
    .update(clientProfiles)
    .set({
      ...rollup,
      ...(options.updatedAt === undefined ? {} : { updated_at: options.updatedAt }),
    })
    .where(
      and(
        eq(clientProfiles.id, profile.id),
        eq(clientProfiles.upload_seq, profile.upload_seq),
        sql`(SELECT COUNT(*) || ':' || COALESCE(SUM(${clientCaseResults.revision}), 0) || ':' || COALESCE(MAX(${clientCaseResults.revision}), 0) FROM ${clientCaseResults} WHERE ${clientCaseResults.profile_id} = ${profile.id}) = ${fingerprint}`
      )
    );
}

/**
 * Summaries use the platform's `summarize`, keyed by the candidate model string the
 * custom table emits. A profile serves as soon as one case ran without error; it fails
 * only once every planned case repetition was uploaded and none did.
 */
export function rollUpClientCases(
  profile: ClientProfileRow,
  rows: readonly GradedClientCase[],
  plannedResults: number
): ClientProfileRollup {
  const model = customRouterCandidateModel(clientProfileEntry(profile));
  const variant = variantFromStorage(profile.variant);
  const overall = emptyRollupGroup();
  const routes = new Map<string, RollupGroup>();
  let succeeded = false;
  for (const row of rows) {
    const error = caseError(row);
    if (error === null) succeeded = true;
    addToRollupGroup(overall, row, error);
    let route = routes.get(row.route_key);
    if (!route) {
      route = emptyRollupGroup();
      routes.set(row.route_key, route);
    }
    addToRollupGroup(route, row, error);
  }
  const overallSummary = rows.length ? summarizeRollupGroup(overall, model, variant, '*') : null;
  const status: ClientProfileStatus = succeeded
    ? 'ready'
    : rows.length >= plannedResults
      ? 'failed'
      : 'pending';
  return {
    status,
    failure_reason: status === 'failed' ? CLIENT_PROFILE_ALL_FAILED_REASON : null,
    results: rows.length,
    accuracy: overallSummary?.accuracy ?? null,
    errors: overallSummary?.errors ?? 0,
    timeouts: overallSummary?.timeouts ?? 0,
    avg_cost_usd: overallSummary?.avgCostUsd ?? null,
    p50_latency_ms: overallSummary?.p50LatencyMs ?? null,
    p95_latency_ms: overallSummary?.p95LatencyMs ?? null,
    route_summaries: [...routes.entries()].map(([routeKey, group]) =>
      summarizeRollupGroup(group, model, variant, routeKey)
    ),
  };
}

/**
 * Recompute the profile summary from every stored case. Concurrent uploads each write
 * their own view; the guard keeps only a view computed from exactly the uploads stored at
 * write time, so a stale view never overwrites a newer one, whether a case was added,
 * removed, or replaced in place.
 */
export async function refreshClientProfileRollup(
  db: D1Database,
  profile: ClientProfileRow,
  plannedResults: number,
  nowIso: string
): Promise<void> {
  const cases = await listGradedClientCases(db, [profile.id]);
  const rollup = rollUpClientCases(profile, cases, plannedResults);
  await rollupUpdateStatement(drizzle(db), profile, cases, rollup, { updatedAt: nowIso });
}

export async function getClientRoutingCaseResults(
  db: D1Database,
  profiles: readonly ClientProfileRow[]
): Promise<OfflineSweep['pairs']> {
  const byId = new Map(profiles.map(profile => [profile.id, profile]));
  const pairs = new Map<string, OfflineSweep['pairs'][number]>();
  for (const row of await listGradedClientCases(db, [...byId.keys()])) {
    const profile = byId.get(row.profile_id);
    if (!profile) continue;
    let pair = pairs.get(profile.id);
    if (!pair) {
      pair = {
        model: customRouterCandidateModel(clientProfileEntry(profile)),
        variant: variantFromStorage(profile.variant),
        results: [],
      };
      pairs.set(profile.id, pair);
    }
    pair.results.push({
      caseId: row.case_id,
      routeKey: row.route_key,
      rep: row.rep,
      score: row.score,
      costUsd: row.cost_usd,
      latencyMs: row.duration_ms,
      error: caseError(row),
      graderCostUsd: 0,
      split: 'train',
    });
  }
  return [...pairs.values()];
}
