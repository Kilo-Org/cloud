import {
  customRouterCandidateModel,
  customRouterEntryKey,
  type AutoRouter,
  type BenchmarkModelSummary,
  type CustomRouterEntryRef,
  type OwnerType,
} from '@kilocode/auto-routing-contracts';
import { and, eq, getTableColumns, inArray, lt, lte, not, or, sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import {
  clientCaseGradingClaims,
  clientCaseResults,
  clientProfiles,
  type ClientProfileStatus,
} from './db-schema';
import { CLIENT_EVAL_REVISION, clientEvalCaseCountForRouter } from './measurement-revision';
import { variantFromStorage, variantToStorage } from './reasoning-effort';
import type { OfflineSweep } from './scoreboard/schema';
import { SummaryGroup } from './summary-stats';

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
const DIRTY_ROLLUP_CACHE_MAX_ENTRIES = 256;
const DIRTY_ROLLUP_CACHE_TTL_MS = 30_000;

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

function identityWhere(columns: ReturnType<typeof identityColumns>) {
  return and(
    eq(clientProfiles.owner_type, columns.owner_type),
    eq(clientProfiles.owner_id, columns.owner_id),
    eq(clientProfiles.router, columns.router),
    eq(clientProfiles.entry_kind, columns.entry_kind),
    eq(clientProfiles.provider, columns.provider),
    eq(clientProfiles.model, columns.model),
    eq(clientProfiles.variant, columns.variant),
    eq(clientProfiles.engine_identity, columns.engine_identity),
    eq(clientProfiles.repetitions, columns.repetitions)
  );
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

type DirtyRollupCacheEntry = {
  rollup: ClientProfileRollup;
  version: string;
  expiresAt: number;
};

const dirtyRollupCache = new Map<string, DirtyRollupCacheEntry>();
let dirtyRollupCacheGeneration = 0;

function dirtyRollupCacheVersion(profile: ClientProfileRow): string {
  return JSON.stringify([
    profile.upload_seq,
    profile.updated_at,
    profile.router,
    profile.repetitions,
    profile.entry_kind,
    profile.provider,
    profile.model,
    profile.variant,
  ]);
}

export function invalidateDirtyClientProfileRollupCache(profileId?: string): void {
  dirtyRollupCacheGeneration += 1;
  if (profileId === undefined) dirtyRollupCache.clear();
  else dirtyRollupCache.delete(profileId);
}

function readDirtyRollupCache(profile: ClientProfileRow, now: number): ClientProfileRollup | null {
  const entry = dirtyRollupCache.get(profile.id);
  if (!entry) return null;
  if (entry.expiresAt <= now || entry.version !== dirtyRollupCacheVersion(profile)) {
    dirtyRollupCache.delete(profile.id);
    return null;
  }
  // Reinsert so Map insertion order tracks least-recently-used entries.
  dirtyRollupCache.delete(profile.id);
  dirtyRollupCache.set(profile.id, entry);
  return entry.rollup;
}

function writeDirtyRollupCache(
  profile: ClientProfileRow,
  version: string,
  rollup: ClientProfileRollup,
  generation: number,
  now: number
): void {
  // A write that invalidated this profile while the case rows were loading wins: never
  // repopulate the cache with a rollup computed from the pre-invalidation snapshot.
  if (generation !== dirtyRollupCacheGeneration) return;
  dirtyRollupCache.delete(profile.id);
  dirtyRollupCache.set(profile.id, {
    rollup,
    version,
    expiresAt: now + DIRTY_ROLLUP_CACHE_TTL_MS,
  });
  while (dirtyRollupCache.size > DIRTY_ROLLUP_CACHE_MAX_ENTRIES) {
    const oldest = dirtyRollupCache.keys().next().value;
    if (oldest === undefined) break;
    dirtyRollupCache.delete(oldest);
  }
}

async function resolveDirtyClientProfileRollups(
  db: D1Database,
  dirty: readonly ClientProfileRow[]
): Promise<Map<string, ClientProfileRollup>> {
  const rollups = new Map<string, ClientProfileRollup>();
  if (dirty.length === 0) return rollups;

  const now = Date.now();
  const generation = dirtyRollupCacheGeneration;
  const misses: { profile: ClientProfileRow; version: string }[] = [];
  for (const profile of dirty) {
    const cached = readDirtyRollupCache(profile, now);
    if (cached) rollups.set(profile.id, cached);
    else misses.push({ profile, version: dirtyRollupCacheVersion(profile) });
  }
  if (misses.length === 0) return rollups;

  const casesByProfile = new Map<string, GradedClientCase[]>();
  for (const row of await listGradedClientCases(
    db,
    misses.map(miss => miss.profile.id)
  )) {
    const cases = casesByProfile.get(row.profile_id);
    if (cases) cases.push(row);
    else casesByProfile.set(row.profile_id, [row]);
  }
  for (const { profile, version } of misses) {
    const cases = casesByProfile.get(profile.id) ?? [];
    const rollup = rollUpClientCases(profile, cases, plannedClientResults(profile));
    rollups.set(profile.id, rollup);
    writeDirtyRollupCache(profile, version, rollup, generation, now);
  }
  return rollups;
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
  const rollups = await resolveDirtyClientProfileRollups(db, dirty);
  if (rollups.size === 0) return rows;
  return rows.map(row => {
    const rollup = rollups.get(row.id);
    return rollup ? { ...row, ...rollup } : row;
  });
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
  for (const profile of dirty) invalidateDirtyClientProfileRollupCache(profile.id);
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

/**
 * Insert a profile or return the existing row when a concurrent upload created it first.
 * Callers that already know the profile is absent can avoid the extra existence read.
 */
export async function createClientProfile(
  db: D1Database,
  identity: ClientProfileIdentity,
  nowIso: string
): Promise<ClientProfileRow> {
  const orm = drizzle(db);
  const columns = identityColumns(identity);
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

export async function ensureClientProfile(
  db: D1Database,
  identity: ClientProfileIdentity,
  nowIso: string
): Promise<ClientProfileRow> {
  const orm = drizzle(db);
  const columns = identityColumns(identity);
  // Select first so the common existing-profile path is a single read: an upsert would
  // write a row (even when it sets updated_at to itself) on every eval result upload.
  const [existing] = await orm.select().from(clientProfiles).where(identityWhere(columns)).limit(1);
  if (existing) return existing;
  // A concurrent insert between the read and this write is resolved by the upsert.
  return createClientProfile(db, identity, nowIso);
}

type ClientCaseSuccessInput = {
  exit_code: number | null;
  timed_out: boolean | number;
  output: string;
};

// One success rule for client cases: zero exit code, no timeout, and non-empty output.
// Each field declares its value and SQL column once; both predicates are derived from the
// same list so grading, upload guards, and read queries cannot drift apart.
type ClientCaseSuccessField = {
  column:
    | typeof clientCaseResults.exit_code
    | typeof clientCaseResults.timed_out
    | typeof clientCaseResults.output;
  value: (row: ClientCaseSuccessInput) => number | string | null;
  expected: number | string;
  equals: boolean;
  sqlPredicate?: () => SQL;
};

const CLIENT_CASE_SUCCESS_FIELDS: readonly ClientCaseSuccessField[] = [
  {
    column: clientCaseResults.exit_code,
    value: (row: ClientCaseSuccessInput) => row.exit_code,
    expected: 0,
    equals: true,
  },
  {
    column: clientCaseResults.timed_out,
    value: (row: ClientCaseSuccessInput) => Number(row.timed_out),
    expected: 0,
    equals: true,
  },
  {
    column: clientCaseResults.output,
    value: (row: ClientCaseSuccessInput) => row.output,
    expected: '',
    equals: false,
    // octet_length() on a bare column reads the byte length from the record header,
    // avoiding the overflow pages that comparing or scanning the full output text would
    // require. length() cannot do this because it counts UTF-8 characters.
    sqlPredicate: () =>
      sql`(${clientCaseResults.output} IS NOT NULL AND octet_length(${clientCaseResults.output}) > 0)`,
  },
] as const;

export function clientCaseRan(row: ClientCaseSuccessInput): boolean {
  return CLIENT_CASE_SUCCESS_FIELDS.every(field =>
    field.equals ? field.value(row) === field.expected : field.value(row) !== field.expected
  );
}

export const clientCaseRanSql = sql`(${sql.join(
  CLIENT_CASE_SUCCESS_FIELDS.map(field =>
    field.sqlPredicate
      ? field.sqlPredicate()
      : sql`(${field.column} IS NOT NULL AND ${field.column} ${field.equals ? sql`= ${field.expected}` : sql`<> ${field.expected}`})`
  ),
  sql` AND `
)})`;

export type StoredClientCase = {
  score: number;
  ran: boolean;
  revision: number;
  pendingGraderUsage: string | null;
};

function storedClientCase(row: {
  score: number | null;
  ran: boolean;
  revision: number | null;
  pendingGraderUsage: string | null;
}): StoredClientCase | null {
  return row.revision === null
    ? null
    : {
        score: row.score ?? 0,
        ran: row.ran,
        revision: row.revision,
        pendingGraderUsage: row.pendingGraderUsage,
      };
}

export async function getClientCase(
  db: D1Database,
  key: { profileId: string; caseId: string; rep: number }
): Promise<StoredClientCase | null> {
  const [row] = await drizzle(db)
    .select({
      score: clientCaseResults.score,
      ran: sql`${clientCaseRanSql}`.mapWith(Boolean),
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
  return row ? storedClientCase(row) : null;
}

/**
 * Read an existing profile and its requested case in one D1 call. The complete identity is
 * matched so a miss is never mistaken for another owner, engine, variant, or repetition.
 */
export async function findClientProfileAndCase(
  db: D1Database,
  identity: ClientProfileIdentity,
  key: { caseId: string; rep: number }
): Promise<{ profile: ClientProfileRow; stored: StoredClientCase | null } | null> {
  const columns = identityColumns(identity);
  const [row] = await drizzle(db)
    .select({
      profile: clientProfiles,
      score: clientCaseResults.score,
      ran: sql`${clientCaseRanSql}`.mapWith(Boolean),
      revision: clientCaseResults.revision,
      pendingGraderUsage: clientCaseResults.pending_grader_usage,
    })
    .from(clientProfiles)
    .leftJoin(
      clientCaseResults,
      and(
        eq(clientCaseResults.profile_id, clientProfiles.id),
        eq(clientCaseResults.case_id, key.caseId),
        eq(clientCaseResults.rep, key.rep)
      )
    )
    .where(identityWhere(columns))
    .limit(1);
  return row
    ? {
        profile: row.profile,
        stored: storedClientCase({
          score: row.score,
          ran: row.ran,
          revision: row.revision,
          pendingGraderUsage: row.pendingGraderUsage,
        }),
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
        setWhere: not(clientCaseRanSql),
      })
      .returning({ revision: clientCaseResults.revision }),
  ]);
  invalidateDirtyClientProfileRollupCache(row.profile_id);
  return stored[0]?.revision ?? null;
}

// A judged grading call is paid for, so one case identity admits one of them at a time. The
// lease outlives the judge request (8 s) and the writes that follow it; a holder that vanishes
// leaves a claim the next upload takes over.
export const CLIENT_GRADING_LEASE_MS = 60_000;
export const MAX_CLIENT_GRADING_ATTEMPTS = 3;
export const CLIENT_GRADING_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000;

type ClientCaseGradingKey = { profileId: string; caseId: string; rep: number };

export type ClientCaseGradingClaimResult =
  | { status: 'claimed' }
  | { status: 'busy' }
  | { status: 'exhausted'; retryAt: string };

/**
 * Take the grading claim for one case identity. A live claim held by another request is busy;
 * an expired claim within the attempt window consumes another attempt; a row that has already
 * used all attempts in its window is exhausted; an expired attempt window starts over at one.
 * The caller re-reads the stored case after winning, because a grading that finished just
 * before the claim leaves a result to return.
 */
export async function claimClientCaseGrading(
  db: D1Database,
  key: ClientCaseGradingKey,
  token: string,
  nowIso: string,
  nowMs: number
): Promise<ClientCaseGradingClaimResult> {
  const windowStartIso = new Date(nowMs - CLIENT_GRADING_ATTEMPT_WINDOW_MS).toISOString();
  const windowExpired = lte(clientCaseGradingClaims.created_at, windowStartIso);
  const lease = { token, lease_until: nowMs + CLIENT_GRADING_LEASE_MS };
  const orm = drizzle(db);
  const [claimed] = await orm
    .insert(clientCaseGradingClaims)
    .values({
      profile_id: key.profileId,
      case_id: key.caseId,
      rep: key.rep,
      attempts: 1,
      created_at: nowIso,
      ...lease,
    })
    .onConflictDoUpdate({
      target: [
        clientCaseGradingClaims.profile_id,
        clientCaseGradingClaims.case_id,
        clientCaseGradingClaims.rep,
      ],
      set: {
        ...lease,
        created_at: sql`CASE WHEN ${windowExpired} THEN ${nowIso} ELSE ${clientCaseGradingClaims.created_at} END`,
        attempts: sql`CASE WHEN ${windowExpired} THEN 1 ELSE ${clientCaseGradingClaims.attempts} + 1 END`,
      },
      setWhere: and(
        lte(clientCaseGradingClaims.lease_until, nowMs),
        or(windowExpired, lt(clientCaseGradingClaims.attempts, MAX_CLIENT_GRADING_ATTEMPTS))
      ),
    })
    .returning({ token: clientCaseGradingClaims.token });
  if (claimed?.token === token) return { status: 'claimed' };

  const [row] = await orm
    .select({
      attempts: clientCaseGradingClaims.attempts,
      lease_until: clientCaseGradingClaims.lease_until,
      created_at: clientCaseGradingClaims.created_at,
    })
    .from(clientCaseGradingClaims)
    .where(
      and(
        eq(clientCaseGradingClaims.profile_id, key.profileId),
        eq(clientCaseGradingClaims.case_id, key.caseId),
        eq(clientCaseGradingClaims.rep, key.rep)
      )
    )
    .limit(1);
  if (
    row &&
    row.lease_until <= nowMs &&
    row.created_at > windowStartIso &&
    row.attempts >= MAX_CLIENT_GRADING_ATTEMPTS
  ) {
    const retryAt = new Date(
      Date.parse(row.created_at) + CLIENT_GRADING_ATTEMPT_WINDOW_MS
    ).toISOString();
    return { status: 'exhausted', retryAt };
  }
  return { status: 'busy' };
}

type ClientUploadKey = { profileId: string; caseId: string; rep: number; revision: number };

function gradingClaimDeleteStatement(
  orm: ReturnType<typeof drizzle>,
  key: ClientCaseGradingKey,
  token: string
) {
  return orm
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

function gradingClaimLeaseReleaseStatement(
  orm: ReturnType<typeof drizzle>,
  key: ClientCaseGradingKey,
  token: string
) {
  return orm
    .update(clientCaseGradingClaims)
    .set({ lease_until: 0 })
    .where(
      and(
        eq(clientCaseGradingClaims.profile_id, key.profileId),
        eq(clientCaseGradingClaims.case_id, key.caseId),
        eq(clientCaseGradingClaims.rep, key.rep),
        eq(clientCaseGradingClaims.token, token)
      )
    );
}

function clearPendingGraderUsageStatement(orm: ReturnType<typeof drizzle>, key: ClientUploadKey) {
  return orm
    .update(clientCaseResults)
    .set({ pending_grader_usage: null })
    .where(clientCaseUploadWhere(key));
}

function deleteClientCaseUploadStatements(orm: ReturnType<typeof drizzle>, key: ClientUploadKey) {
  // Clear the rollup freshness marker only when this revision is actually deleted, so a
  // losing delete cannot invalidate a rollup of the stored upload.
  const matchingUpload = sql`EXISTS (SELECT 1 FROM ${clientCaseResults} WHERE ${clientCaseResults.profile_id} = ${key.profileId} AND ${clientCaseResults.case_id} = ${key.caseId} AND ${clientCaseResults.rep} = ${key.rep} AND ${clientCaseResults.revision} = ${key.revision})`;
  return [
    orm
      .update(clientProfiles)
      .set({ p50_latency_ms: null })
      .where(and(eq(clientProfiles.id, key.profileId), matchingUpload)),
    orm.delete(clientCaseResults).where(clientCaseUploadWhere(key)),
  ] as const;
}

/** Remove the grading claim after a successful grading; another holder's claim stays untouched. */
export async function releaseClientCaseGrading(
  db: D1Database,
  key: ClientCaseGradingKey,
  token: string
): Promise<void> {
  await gradingClaimDeleteStatement(drizzle(db), key, token);
}

/**
 * Release only the active lease after a failed or unbilled grading, keeping the row so its
 * attempt count survives the retry. Another holder's claim stays untouched.
 */
export async function releaseClientCaseGradingLease(
  db: D1Database,
  key: ClientCaseGradingKey,
  token: string
): Promise<void> {
  await gradingClaimLeaseReleaseStatement(drizzle(db), key, token);
}

/** Remove one upload, matched by its revision, after its grading could not be billed. */
export async function deleteClientCaseUpload(db: D1Database, key: ClientUploadKey): Promise<void> {
  const orm = drizzle(db);
  await orm.batch(deleteClientCaseUploadStatements(orm, key));
  invalidateDirtyClientProfileRollupCache(key.profileId);
}

/** Mark one upload's grader usage as acknowledged by the usage writer. */
export async function clearPendingGraderUsage(db: D1Database, key: ClientUploadKey): Promise<void> {
  await clearPendingGraderUsageStatement(drizzle(db), key);
}

/** Acknowledge billed usage and remove the finished grading claim in one D1 batch. */
export async function acknowledgeGraderUsageAndReleaseGrading(
  db: D1Database,
  uploadKey: ClientUploadKey,
  grading: { key: ClientCaseGradingKey; token: string }
): Promise<void> {
  const orm = drizzle(db);
  const statements = [
    clearPendingGraderUsageStatement(orm, uploadKey),
    gradingClaimDeleteStatement(orm, grading.key, grading.token),
  ];
  await orm.batch(statements as [(typeof statements)[number], ...(typeof statements)[number][]]);
}

/** Remove a failed upload and release its grading lease in one D1 batch. */
export async function deleteClientCaseUploadAndReleaseGradingLease(
  db: D1Database,
  uploadKey: ClientUploadKey,
  grading: { key: ClientCaseGradingKey; token: string }
): Promise<void> {
  const orm = drizzle(db);
  const statements = [
    ...deleteClientCaseUploadStatements(orm, uploadKey),
    gradingClaimLeaseReleaseStatement(orm, grading.key, grading.token),
  ];
  await orm.batch(statements as [(typeof statements)[number], ...(typeof statements)[number][]]);
  invalidateDirtyClientProfileRollupCache(uploadKey.profileId);
}

function clientCaseUploadWhere(key: ClientUploadKey) {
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
          clientCaseRanSql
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

type GradedClientCase = Omit<ClientCaseResultRow, 'output' | 'pending_grader_usage'> & {
  ran: boolean;
};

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
          ran: sql`${clientCaseRanSql}`.mapWith(Boolean),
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

function caseError(row: Pick<GradedClientCase, 'ran' | 'exit_code' | 'timed_out'>): string | null {
  if (row.ran) return null;
  if (row.timed_out) return 'timed out';
  if (row.exit_code !== 0) return `exit code ${row.exit_code ?? 'none'}`;
  return 'empty output';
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

function summarizeRollupGroup(
  group: SummaryGroup,
  model: string,
  variant: string | null,
  routeKey: string
): BenchmarkModelSummary {
  return group.summarize(model, variant, routeKey);
}

function plannedClientResults(profile: Pick<ClientProfileRow, 'router' | 'repetitions'>): number {
  return clientEvalCaseCountForRouter(profile.router, CLIENT_EVAL_REVISION) * profile.repetitions;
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
  const overall = new SummaryGroup();
  const routes = new Map<string, SummaryGroup>();
  let succeeded = false;
  for (const row of rows) {
    const error = caseError(row);
    if (error === null) succeeded = true;
    overall.add(row.score, row.cost_usd, row.duration_ms, error !== null, row.timed_out);
    let route = routes.get(row.route_key);
    if (!route) {
      route = new SummaryGroup();
      routes.set(row.route_key, route);
    }
    route.add(row.score, row.cost_usd, row.duration_ms, error !== null, row.timed_out);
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
  invalidateDirtyClientProfileRollupCache(profile.id);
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
