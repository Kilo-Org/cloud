/**
 * User-paid custom-pool benchmarks: quote, explicit confirm, progress and pause.
 *
 * Nothing here can start spending on its own. A quote is a read-only plan; only the `start`
 * action (one click, forwarded by the web after it authorized the saved pool) consumes a
 * quote. A request spends nothing until its whole planned case set is staged in bounded D1
 * batches; only then does it become `active`, which is what lets the scheduler claim its
 * cases. Staging resumes from a progress read or the cron reconcile, so a maximal pool is
 * paged across transactions instead of being dumped into one.
 *
 * Money is not this worker's business: the gateway's native per-model usage charges the
 * payer while a case runs (just-in-time), and D1 keeps the accounting receipt. This worker
 * therefore never reserves, charges or releases credit; it reports what the durable rows say
 * and publishes alias pins.
 *
 * Case slots come from {@link PaidBenchmarkPlan}, which is frozen with the quote: a pool
 * edit, a case-dataset deploy or an alias move can only invalidate a quote, never change
 * what an already-confirmed one measures.
 */
import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_USAGE_RECEIPTS_PATH,
  BenchmarkUsageReceiptResponseSchema,
  PaidBenchmarkCaseStatusSchema,
  PaidBenchmarkWorkerRequestSchema,
  isPaidBenchmarkActiveRequestStatus,
  POLICY_SETTINGS,
  benchmarkProjectId,
  type BenchmarkPayerType,
  type BenchmarkUsageReceipt,
  type BenchmarkUsageReceiptResponse,
  type CustomRouterBenchmarkContext,
  type PaidBenchmarkCaseStatus,
  type PaidBenchmarkProgress,
  type PaidBenchmarkQuote,
  type PaidBenchmarkStartResult,
} from '@kilocode/auto-routing-contracts';
import type { Hono } from 'hono';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_WEB_USAGE_RECEIPTS_READ,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { GOVERNED_ROUTE_TABLE } from './auth';
import { formatError } from './error-log';
import { fetchBenchmarkModelCatalog, catalogModelVariants } from './platform-models';
import type { HonoEnv } from './hono-env';
import {
  BenchmarkPaidPlanError,
  computeEngineIdentity,
  deliverPaidCaseCancellations,
  paidRunIdForRequest,
  startPaidRequestRun,
} from './run';
import {
  acceptPaidAttemptUsageStatements,
  activatePaidBenchmarkRequestStatements,
  advanceStagedSlotsStatement,
  backfillPaidRequestDisplaysIfQueued,
  closeTerminalIncompletePaidRequestStatements,
  completePaidBenchmarkRequestStatements,
  createPaidBenchmarkQuote,
  deleteExpiredPaidBenchmarkQuotes,
  drainPaidDisplayBackfill,
  enqueuePaidCaseBatchStatements,
  enqueuePaidPoolPinsStatement,
  failPaidBenchmarkRequestStatements,
  markPaidCasesReusedBatchStatements,
  paidCaseRunId,
  paidUnfundedStopOutcome,
  pausePaidBenchmarkRequestStatements,
  pausePaidUnfundedCaseStatements,
  readActiveRequestLiveness,
  readActiveRequestLivenessBatch,
  readPaidCaseRun,
  readPaidBenchmarkProgress,
  readPaidBenchmarkProgressSnapshot,
  readPaidBenchmarkQuote,
  readPaidBenchmarkRequest,
  startPaidBenchmarkRequestStatements,
  type ActiveRequestLiveness,
  type PaidBenchmarkRequestRow,
  type PaidCaseKey,
  type PaidCreditOwner,
} from './paid-case-store';
import {
  PaidBenchmarkPlanSchema,
  SERVING_EVIDENCE_GONE_REASON,
  buildPaidBenchmarkPlan,
  decodePlanPairBits,
  isPinOnlyPlan,
  ownerOf,
  planBitsetHasSlot,
  planSlotAt,
  planSlotCount,
  planSlotKey,
  readPairsOpenCaseRuns,
  readPairsPendingOutputs,
  readPairsStoredDraws,
  readPlatformRequestedPairs,
  readServingPairsStillReady,
  stableStringify,
  type DecodedPlanPairBits,
  type OpenCaseRun,
  type PaidBenchmarkPlan,
  type StoredDraw,
} from './paid-benchmark-plan';
import { drainPaidBillingOutbox, postWebInternalJson } from './paid-billing';
import { exactPairKey } from './db';
import { PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL } from './db-schema';
import { STAGE_SLICE_MAX_SLOTS } from './d1-limits';
import {
  ACTIVE_MEASUREMENT_REVISION,
  deciderCaseIdsForRouter,
  minimumCaseRevisions,
} from './measurement-revision';
import { variantFromStorage } from './reasoning-effort';
import type { StsBrokerEnv } from './secrets';

/** How long a displayed quote stays confirmable. */
export const PAID_QUOTE_TTL_MS = 30 * 60 * 1000;
/**
 * Slots per staging batch: the store's per-batch case cap (`STAGE_SLICE_MAX_SLOTS`), so one
 * slice is exactly one accepted `batch()`. The slice is a transaction size, not a binding
 * limit: the case and repetition lists travel as one JSON parameter each, so the batch's
 * widest statement binds nine values whatever the slice names.
 */
const STAGE_BATCH_SLOTS = STAGE_SLICE_MAX_SLOTS;
/** Slots one request or one browser poll may stage, so a maximal pool is paged, not dumped. */
const STAGE_BUDGET_SLOTS = 400;
/**
 * Why a request whose own run already ended is closed with unmeasured cases left.
 *
 * The request's deterministic run is the only owner of its staged work, so once that run is
 * terminal no retry of this request can measure the rest. The owner gets a retryable failure
 * and a fresh estimate instead of an `active` row that waits on work nobody will do.
 */
export const PAID_RUN_TERMINAL_INCOMPLETE_REASON =
  'The benchmark run ended before all cases finished.';
/**
 * Slots the one-minute tick stages across all of its live `preparing` requests.
 *
 * Sized from the widest real pool rather than from one request: a saved pool holds up to 20
 * entries and each expands into one concrete pair per catalog reasoning variant, so a large
 * efficient pool plans tens of pairs. At the measured 597 cases × 3 repetitions that is 121,788
 * slots for the widest quotable pool, and the old 80 slots a minute needed hours, so a large
 * pool could only activate while the browser kept polling. 4,400 slots stage that plan in about
 * 28 minutes — a 2.2× margin inside {@link STAGE_ABANDON_MS} — in 50 batches of 88, and keep
 * the whole tick measured by `scheduled-tick-budget.test.ts` under 700 of the 1,000 queries one
 * Worker invocation may send to D1, including the case where all 50 slots serve a request.
 */
const CRON_STAGE_BUDGET_SLOTS = 4_400;
/**
 * Live requests one tick will stage or settle. One live request per saved pool is the unique
 * index's rule, and the pool cap per owner bounds the realistic population (10 pools × owners,
 * far below this), so the bound exists only to keep one invocation's query count predictable;
 * the scan is stalest-first, so a request beyond it is served first next tick rather than
 * starved.
 */
const CRON_STAGE_MAX_REQUESTS_PER_TICK = 50;
/**
 * A request whose staging makes no progress for this long is closed, never left dangling.
 * Measured from the last slot actually staged (`last_staged_at`, else creation) on a tick that
 * offered the request budget, so a request that waited for the shared budget is not closed.
 * It applies only while the plan is still incomplete.
 */
const STAGE_ABANDON_MS = 60 * 60 * 1000;
/**
 * How long a fully staged request may wait for activation. Activation normally happens in the
 * same pass that stages its last slot, so this only covers a persistent failure (a storage
 * fault on the activation write that every retry hits). Measured from the last staged slot and
 * deliberately longer than {@link STAGE_ABANDON_MS}: the plan is complete, so the owner is not
 * asked to redo staging, and nothing has been charged.
 */
const STAGE_ACTIVATION_GRACE_MS = 2 * STAGE_ABANDON_MS;
/** A deferred native usage row lags its response by a moment; poll briefly, then disclose. */
const RECEIPT_POLL_DELAYS_MS = [250, 500, 1_000];
/** Admission tries one immediate bounded reread before falling back to delayed retries. */
export const PAID_RECEIPT_ADMISSION_POLL_DELAYS_MS = [0, ...RECEIPT_POLL_DELAYS_MS] as const;
/**
 * Usage receipt rows per D1 batch: each admitted row contributes three statements, so this
 * keeps a batch well inside D1's statement limits while replacing one round trip per row.
 */
const USAGE_RECEIPT_BATCH_ROWS = 20;
/** Live requests reconciled concurrently in one tick; bounded so D1 work stays predictable. */
const RECONCILE_CONCURRENCY = 4;

/** Run one async worker per item with at most `limit` items in flight at once. */
async function forEachBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

type PaidBenchmarkEnv = HonoEnv['Bindings'];

/** The bindings a receipt read needs; a caller can pass its own narrower Worker env. */
type UsageReceiptsEnv = Pick<PaidBenchmarkEnv, 'BENCH_DB' | 'STS'> &
  WebInternalAuthEnv & { KILO_WEB_API_BASE_URL: string; STS_ENVIRONMENT?: string } & StsBrokerEnv;

/** One admitted model request considered by receipt reconciliation. */
type AdmittedReceiptRow = {
  id: string;
  engine_identity: string;
  model: string;
  variant: string;
  rep: number;
  case_id: string;
  generation: number;
  pool_request_id: string | null;
  owner_type: BenchmarkPayerType | null;
  owner_id: string | null;
  platform_covered: number;
  usage_id: string;
  assignment_id: string | null;
  project_id: string | null;
  platform_organization_id: string | null;
};

/** The most recent request for one saved pool, which is what a progress read without an id means. */
async function readLatestRequest(
  db: D1Database,
  owner: PaidCreditOwner,
  routerId: string
): Promise<PaidBenchmarkRequestRow | null> {
  return db
    .prepare(
      `SELECT * FROM paid_benchmark_requests
      WHERE owner_type = ? AND owner_id = ? AND router_id = ?
      ORDER BY created_at DESC LIMIT 1`
    )
    .bind(owner.ownerType, owner.ownerId, routerId)
    .first<PaidBenchmarkRequestRow>();
}

/**
 * The request currently holding this pool's only live-request slot, if any. One live request
 * per saved pool is the unique index's own rule, so this is the same predicate, read as a row.
 */
async function readLiveRequest(
  db: D1Database,
  owner: PaidCreditOwner,
  routerId: string
): Promise<PaidBenchmarkRequestRow | null> {
  return db
    .prepare(
      `SELECT * FROM paid_benchmark_requests
      WHERE owner_type = ? AND owner_id = ? AND router_id = ?
        AND status IN ${PAID_BENCHMARK_ACTIVE_REQUEST_STATUSES_SQL}
      ORDER BY created_at DESC LIMIT 1`
    )
    .bind(owner.ownerType, owner.ownerId, routerId)
    .first<PaidBenchmarkRequestRow>();
}

/**
 * A stored plan, or null when it is not readable. The text is a durable column that can be
 * corrupted independently of this code, so a parse failure is a value (`null`), not a throw:
 * the caller closes that one request instead of aborting the pass.
 */
function decodePlan(plan: string): PaidBenchmarkPlan | null {
  let raw: unknown;
  try {
    raw = JSON.parse(plan);
  } catch {
    return null;
  }
  const parsed = PaidBenchmarkPlanSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Bounded per-isolate cache of confirmed preparing plans, keyed by D1 binding identity and
 * quote id. Plans are frozen for the life of a quote, so a decoded plan can serve repeated
 * progress polls and reconcile ticks without re-reading the blob or re-running Zod validation.
 * Entries also expire so an observed request transition that missed an explicit invalidation
 * cannot keep a plan alive forever, and oversize plans bypass the cache entirely.
 */
const PAID_PLAN_CACHE_MAX_ENTRIES = 64;
const PAID_PLAN_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const PAID_PLAN_CACHE_TTL_MS = 10 * 60 * 1000;

type PaidPlanCacheEntry = {
  plan: PaidBenchmarkPlan;
  bytes: number;
  expiresAt: number;
};

const paidPlanCache = new Map<string, PaidPlanCacheEntry>();
let paidPlanCacheBytes = 0;
let nextPaidPlanCacheDbId = 1;
const paidPlanCacheDbIds = new WeakMap<D1Database, number>();

function paidPlanCacheKey(db: D1Database, quoteId: string): string {
  let dbId = paidPlanCacheDbIds.get(db);
  if (dbId === undefined) {
    dbId = nextPaidPlanCacheDbId;
    nextPaidPlanCacheDbId += 1;
    paidPlanCacheDbIds.set(db, dbId);
  }
  return `${dbId}\u0000${quoteId}`;
}

function invalidateCachedPlan(db: D1Database, quoteId: string): void {
  const key = paidPlanCacheKey(db, quoteId);
  const entry = paidPlanCache.get(key);
  if (!entry) return;
  paidPlanCache.delete(key);
  paidPlanCacheBytes -= entry.bytes;
}

function getCachedPlan(db: D1Database, quoteId: string): PaidBenchmarkPlan | null {
  const key = paidPlanCacheKey(db, quoteId);
  const entry = paidPlanCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    paidPlanCache.delete(key);
    paidPlanCacheBytes -= entry.bytes;
    return null;
  }
  // Touch on hit so the byte/entry caps evict least-recently-used plans first.
  paidPlanCache.delete(key);
  paidPlanCache.set(key, entry);
  return entry.plan;
}

function storeCachedPlan(
  db: D1Database,
  quoteId: string,
  plan: PaidBenchmarkPlan,
  planText: string
): void {
  // UTF-16 code units overestimate ASCII JSON bytes slightly, which is the conservative bound.
  const bytes = Math.max(1, planText.length * 2);
  if (bytes > PAID_PLAN_CACHE_MAX_BYTES) return;
  const key = paidPlanCacheKey(db, quoteId);
  const previous = paidPlanCache.get(key);
  if (previous) {
    paidPlanCache.delete(key);
    paidPlanCacheBytes -= previous.bytes;
  }
  paidPlanCache.set(key, { plan, bytes, expiresAt: Date.now() + PAID_PLAN_CACHE_TTL_MS });
  paidPlanCacheBytes += bytes;
  while (
    paidPlanCache.size > PAID_PLAN_CACHE_MAX_ENTRIES ||
    paidPlanCacheBytes > PAID_PLAN_CACHE_MAX_BYTES
  ) {
    const oldest = paidPlanCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = paidPlanCache.get(oldest);
    paidPlanCache.delete(oldest);
    if (entry) paidPlanCacheBytes -= entry.bytes;
  }
}

function decodeAndCachePlan(
  db: D1Database,
  quoteId: string,
  planText: string
): PaidBenchmarkPlan | null {
  const cached = getCachedPlan(db, quoteId);
  if (cached) return cached;
  const plan = decodePlan(planText);
  if (!plan) return null;
  storeCachedPlan(db, quoteId, plan, planText);
  return plan;
}

function requestOwnedBy(
  request: PaidBenchmarkRequestRow,
  owner: PaidCreditOwner,
  routerId: string
): boolean {
  return (
    request.owner_type === owner.ownerType &&
    request.owner_id === owner.ownerId &&
    request.router_id === routerId
  );
}

export type PaidStageOutcome =
  | { status: 'staged'; staged: number; total: number; complete: boolean }
  | { status: 'aborted'; reason: string };

/** Read one request's stored staged count by primary key (no aggregate scan). */
async function readStoredStagedCount(
  db: D1Database,
  requestId: string,
  fallback: number
): Promise<number> {
  const row = await db
    .prepare('SELECT staged_cases FROM paid_benchmark_requests WHERE id = ?')
    .bind(requestId)
    .first<{ staged_cases: number }>();
  return Number(row?.staged_cases ?? fallback);
}

/**
 * Stage the next bounded slice of a plan. Every slot is written once and the next slice is
 * the row count, so concurrent or replayed staging is idempotent: a slot with its progress
 * row already present is a no-op under the request-case primary key.
 *
 * A slot the quote classified as platform-covered must still have its sticky platform case
 * run. A slot the quote promised for free must still have a valid stored draw. If either
 * changed, staging stops and asks for a new quote instead of measuring something the owner
 * never approved.
 */
export async function stagePaidBenchmarkRequest(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  plan: PaidBenchmarkPlan,
  options: { budgetSlots?: number; now?: number } = {}
): Promise<PaidStageOutcome> {
  const db = env.BENCH_DB;
  const total = planSlotCount(plan);
  if (request.plan_cases !== total)
    return {
      status: 'aborted',
      reason: 'The quoted case set does not match this pool; request a new estimate.',
    };
  // A pin-move quote promises every slot as an already-served reuse: the pin may only move onto
  // a target whose ready profile still exists. Re-read exactly those pairs before the first
  // write, so a measurement that disappeared between quote and click refuses instead of
  // enqueuing a pin onto evidence that is gone. A request that already staged a slot is past
  // that decision, so the check is skipped on a resumed or replayed staging pass. It reads the
  // plan's own pairs only and creates no measurement.
  const minimums = minimumCaseRevisions(plan.router, plan.revision);
  let budget = options.budgetSlots ?? STAGE_BUDGET_SLOTS;
  // Kilo's ownership of a pair is a fact about the pair, not about the slice: a wide covered
  // plan spans the same pairs batch after batch, so it is read once per pair per pass instead
  // of once per slice (which would be one D1 query per batch on a fully covered pool).
  const platformOwnership = new Map<string, boolean>();
  // The plan's base64 bitsets are immutable for this pass, so each pair decodes once instead of
  // on every slot classification (`missing`/`covered` bit reads). Bounded by plan.pairs.length.
  const pairBits = new Map<number, DecodedPlanPairBits>();
  // Pair-scoped evidence is read once per pass (not once per slice): a wide plan crosses
  // the same pair slice after slice. The reads are restricted to the slots this pass can
  // actually stage (never the whole pair), so a small multi-tick pass stays bounded. They
  // are also hints only: the reuse write revalidates draw/pending eligibility in the same
  // SQL batch, so a concurrent invalidation or output recovery between slices can never
  // turn a stale read into a false `reused` row. If that write suppresses a slot, the
  // advance probe does not move and the slice is re-evaluated once below from fresh reads.
  const caseIndexById = new Map(plan.caseIds.map((caseId, index) => [caseId, index]));
  const decodePairBitsAt = (pairIndex: number): DecodedPlanPairBits => {
    let bits = pairBits.get(pairIndex);
    if (!bits) {
      const pair = plan.pairs[pairIndex];
      if (!pair) throw new Error('paid benchmark plan slice lost its pair');
      bits = decodePlanPairBits(pair);
      pairBits.set(pairIndex, bits);
    }
    return bits;
  };
  type PassPairFilter = {
    caseIds: Set<string>;
    reps: Set<number>;
    coveredMissing: boolean;
  };
  const buildPassFilters = (from: number, slots: number) => {
    const filters = new Map<number, PassPairFilter>();
    const end = Math.min(total, from + slots);
    for (let index = from; index < end; index += 1) {
      const slot = planSlotAt(plan, index);
      if (!slot) continue;
      const caseId = plan.caseIds[slot.caseIndex];
      if (caseId === undefined) continue;
      let entry = filters.get(slot.pairIndex);
      if (!entry) {
        entry = { caseIds: new Set(), reps: new Set(), coveredMissing: false };
        filters.set(slot.pairIndex, entry);
      }
      entry.caseIds.add(caseId);
      entry.reps.add(slot.rep);
      const pair = plan.pairs[slot.pairIndex];
      if (pair && !pair.serving) {
        const bits = decodePairBitsAt(slot.pairIndex);
        if (
          planBitsetHasSlot(bits.covered, slot.caseIndex, plan.repetitions, slot.rep) &&
          planBitsetHasSlot(bits.missing, slot.caseIndex, plan.repetitions, slot.rep)
        )
          entry.coveredMissing = true;
      }
    }
    return filters;
  };
  const pairEvidence = new Map<
    number,
    {
      draws: StoredDraw[];
      pendings: Array<{ case_id: string; rep: number }>;
      runs: OpenCaseRun[] | null;
    }
  >();
  const loadPassWindowEvidence = async (filters: Map<number, PassPairFilter>) => {
    const missing: Array<{ pairIndex: number; covered: boolean }> = [];
    const caseIds = new Set<string>();
    const reps = new Set<number>();
    for (const [pairIndex, filter] of filters) {
      const pair = plan.pairs[pairIndex];
      if (!pair || pair.serving || pairEvidence.has(pairIndex)) continue;
      missing.push({ pairIndex, covered: filter.coveredMissing });
      for (const caseId of filter.caseIds) caseIds.add(caseId);
      for (const rep of filter.reps) reps.add(rep);
    }
    if (missing.length === 0) return;
    const resolved = (pairIndex: number) => {
      const pair = plan.pairs[pairIndex];
      if (!pair) throw new Error('paid benchmark plan slice lost its pair');
      return { model: pair.model, variant: variantFromStorage(pair.variant) };
    };
    const pairs = missing.map(entry => resolved(entry.pairIndex));
    const coveredPairs = missing
      .filter(entry => entry.covered)
      .map(entry => resolved(entry.pairIndex));
    const caseList = [...caseIds];
    const repList = [...reps];
    const shared = {
      router: plan.router,
      engineIdentity: plan.engineIdentity,
      repetitions: plan.repetitions,
      pairs,
      minimumRevisions: minimums,
      caseIds: caseList,
      reps: repList,
    };
    const runsPromise: Promise<Awaited<ReturnType<typeof readPairsOpenCaseRuns>>> =
      coveredPairs.length > 0
        ? readPairsOpenCaseRuns(db, {
            engineIdentity: plan.engineIdentity,
            pairs: coveredPairs,
            caseIds: caseList,
            reps: repList,
            includePayers: false,
          })
        : Promise.resolve(new Map<string, OpenCaseRun[]>());
    const [drawsByPair, pendingsByPair, runsByPair] = await Promise.all([
      readPairsStoredDraws(db, shared),
      readPairsPendingOutputs(db, shared),
      runsPromise,
    ]);
    for (const entry of missing) {
      const pair = plan.pairs[entry.pairIndex];
      if (!pair) throw new Error('paid benchmark plan slice lost its pair');
      const key = exactPairKey(pair.model, variantFromStorage(pair.variant));
      pairEvidence.set(entry.pairIndex, {
        draws: drawsByPair.get(key) ?? [],
        pendings: pendingsByPair.get(key) ?? [],
        runs: entry.covered ? (runsByPair.get(key) ?? []) : null,
      });
    }
  };
  // One primary-key read before the loop, then the advance statement's `RETURNING` row
  // after every slice. The per-slice COUNT(*) over every staged row is gone.
  let stagedCount = await readStoredStagedCount(db, request.id, request.staged_cases);
  let passWindowStart = stagedCount;
  let passWindowEnd = Math.min(total, stagedCount + budget);
  let passFilters = buildPassFilters(stagedCount, budget);
  if (stagedCount === 0 && isPinOnlyPlan(plan) && !(await readServingPairsStillReady(db, plan)))
    return { status: 'aborted', reason: SERVING_EVIDENCE_GONE_REASON };
  // One immediate fresh-evidence retry of a slice whose guarded reuse write suppressed rows,
  // so a mid-pass invalidation aborts or re-measures instead of stranding the cursor below
  // `plan_cases`. The retry keeps the original's width and is not charged to the tick budget
  // twice (`budget` already accounted for the slice it repairs).
  let recheckSize: number | null = null;
  while (stagedCount < total && (budget > 0 || recheckSize !== null)) {
    const start = stagedCount;
    const rechecking = recheckSize !== null;
    // The slice is the smaller of one D1-bound batch and what this request still has budget
    // for, so a tick can never stage past the share it was offered.
    const sliceSize =
      recheckSize === null ? Math.min(STAGE_BATCH_SLOTS, budget, total - start) : recheckSize;
    recheckSize = null;
    const slice: { pairIndex: number; caseIndex: number; rep: number }[] = [];
    for (let index = start; index < start + sliceSize; index += 1) {
      const slot = planSlotAt(plan, index);
      if (slot) slice.push(slot);
    }
    if (slice.length === 0) break;

    const byPairIndex = new Map<number, typeof slice>();
    for (const slot of slice) {
      const group = byPairIndex.get(slot.pairIndex) ?? [];
      group.push(slot);
      byPairIndex.set(slot.pairIndex, group);
    }
    // Concurrent staging can jump the cursor past the window this pass planned for; widen
    // the window and drop stale evidence rather than resolving a slot with incomplete data.
    const windowEnd = Math.min(total, start + budget);
    if (start < passWindowStart || windowEnd > passWindowEnd) {
      passWindowStart = start;
      passWindowEnd = windowEnd;
      passFilters = buildPassFilters(start, budget);
      pairEvidence.clear();
    }
    // One batched evidence read per pass window (and once more after a recheck), covering
    // every uncached non-serving pair in the window instead of one query pair at a time.
    await loadPassWindowEvidence(passFilters);
    const statements: D1PreparedStatement[] = [];
    // Reused and serving slots are written once for the whole slice, not once per slot.
    // Slots justified by stored draws/pending outputs must re-prove eligibility at write
    // time; a serving pair is quote-promised and needs no stored-draw check.
    const reusedBatch: {
      key: PaidCaseKey;
      coveredByKilo: boolean;
      requireEvidence: boolean;
    }[] = [];
    let reuseStatement: { index: number; count: number } | null = null;
    const pairStates = new Map<
      number,
      {
        bits: DecodedPlanPairBits;
        reusable: Set<number>;
        openBySlot: Map<number, OpenCaseRun>;
        ownershipKey: string;
      }
    >();
    const ownershipNeeded = new Map<string, { model: string; variant: string | null }>();
    for (const [pairIndex, group] of byPairIndex) {
      const pair = plan.pairs[pairIndex];
      if (!pair) throw new Error('paid benchmark plan slice lost its pair');
      if (pair.serving) continue;
      const bits = decodePairBitsAt(pairIndex);
      const resolvedPair = { model: pair.model, variant: variantFromStorage(pair.variant) };
      const evidence = pairEvidence.get(pairIndex);
      if (!evidence) throw new Error('paid benchmark plan slice lost its pair evidence');
      const reusable = new Set<number>();
      for (const draw of evidence.draws) {
        const caseIndex = caseIndexById.get(draw.case_id);
        if (caseIndex !== undefined) reusable.add(caseIndex * plan.repetitions + draw.rep);
      }
      for (const pending of evidence.pendings) {
        const caseIndex = caseIndexById.get(pending.case_id);
        if (caseIndex !== undefined) reusable.add(caseIndex * plan.repetitions + pending.rep);
      }
      const openBySlot = new Map(
        (evidence.runs ?? [])
          .filter(run => run.status === 'queued' || run.status === 'running')
          .flatMap(run => {
            const caseIndex = caseIndexById.get(run.case_id);
            return caseIndex === undefined
              ? []
              : [[caseIndex * plan.repetitions + run.rep, run] as const];
          })
      );
      const needsOwnership = group.some(slot => {
        if (!planBitsetHasSlot(bits.covered, slot.caseIndex, plan.repetitions, slot.rep))
          return false;
        if (!planBitsetHasSlot(bits.missing, slot.caseIndex, plan.repetitions, slot.rep))
          return false;
        const bit = slot.caseIndex * plan.repetitions + slot.rep;
        if (reusable.has(bit)) return false;
        const open = openBySlot.get(bit);
        return !open || open.platform_covered !== 1;
      });
      const ownershipKey = `${resolvedPair.model}\u001f${resolvedPair.variant}`;
      if (needsOwnership && !platformOwnership.has(ownershipKey))
        ownershipNeeded.set(ownershipKey, resolvedPair);
      pairStates.set(pairIndex, { bits, reusable, openBySlot, ownershipKey });
    }
    if (ownershipNeeded.size > 0) {
      const owned = await readPlatformRequestedPairs(db, {
        router: plan.router,
        engineIdentity: plan.engineIdentity,
        repetitions: plan.repetitions,
        pairs: [...ownershipNeeded.values()],
      });
      for (const [ownershipKey, resolvedPair] of ownershipNeeded)
        platformOwnership.set(
          ownershipKey,
          owned.has(exactPairKey(resolvedPair.model, resolvedPair.variant))
        );
    }
    for (const [pairIndex, group] of byPairIndex) {
      const pair = plan.pairs[pairIndex];
      if (!pair) throw new Error('paid benchmark plan slice lost its pair');
      if (pair.serving) {
        // The quote recorded this pair as already serving: every slot is a free reuse and the
        // store is never asked about it, so a v3 probe draw or a new revision cannot create a
        // new measured job here.
        for (const slot of group)
          reusedBatch.push({
            key: planSlotKey(plan, slot),
            coveredByKilo: false,
            requireEvidence: false,
          });
        continue;
      }
      const state = pairStates.get(pairIndex);
      if (!state) throw new Error('paid benchmark plan slice lost its pair state');
      const { bits, reusable, openBySlot, ownershipKey } = state;
      // Covered slots join the same batch as measurable ones: the store's enqueue writes
      // the row either way, and the quote's covered bit rides on the case itself.
      const measurable: (PaidCaseKey & { coveredByKilo?: boolean })[] = [];
      const pairIsPlatformOwned = platformOwnership.get(ownershipKey) ?? false;
      for (const slot of group) {
        const key = planSlotKey(plan, slot);
        const bit = slot.caseIndex * plan.repetitions + slot.rep;
        const missingSlot = planBitsetHasSlot(
          bits.missing,
          slot.caseIndex,
          plan.repetitions,
          slot.rep
        );
        const covered = planBitsetHasSlot(bits.covered, slot.caseIndex, plan.repetitions, slot.rep);
        if (!missingSlot) {
          if (!reusable.has(bit))
            return {
              status: 'aborted',
              reason: `A reused result for ${pair.model} is no longer available; request a new estimate.`,
            };
          reusedBatch.push({ key, coveredByKilo: covered, requireEvidence: true });
          continue;
        }
        if (reusable.has(bit)) {
          reusedBatch.push({ key, coveredByKilo: covered, requireEvidence: true });
          continue;
        }
        if (covered) {
          // The quote promised this slot as Kilo-paid. Revalidate against the same durable
          // source the quote used — a latched case run *or* live platform ownership of the
          // pair at this engine/repetition count — and refuse rather than charge silently if
          // coverage is gone. The ownership read is one per slice (`pairIsPlatformOwned`).
          const open = openBySlot.get(bit);
          if ((!open || open.platform_covered !== 1) && !pairIsPlatformOwned)
            return {
              status: 'aborted',
              reason: `Kilo platform coverage for ${pair.model} changed; request a new estimate.`,
            };
          // The platform pays this case run; the request only displays it as covered. The
          // approved covered bit travels with the slot: even if platform membership falls
          // between staging and the permit, the store's selection/admit guard refuses to make
          // this plan the payer, so the slot can never become a silent user charge.
          measurable.push({ ...key, coveredByKilo: true });
          continue;
        }
        measurable.push(key);
      }
      if (measurable.length > 0)
        statements.push(
          ...enqueuePaidCaseBatchStatements(db, {
            requestId: request.id,
            cases: measurable,
            eligibility: {
              router: plan.router,
              engineIdentity: plan.engineIdentity,
              minimumRevisions: minimums,
            },
            reclaim: true,
            recount: false,
            now: options.now,
          })
        );
    }
    if (reusedBatch.length > 0) {
      reuseStatement = { index: statements.length, count: reusedBatch.length };
      statements.push(
        ...markPaidCasesReusedBatchStatements(db, {
          requestId: request.id,
          cases: reusedBatch,
          evidence: {
            router: plan.router,
            engineIdentity: plan.engineIdentity,
            repetitions: plan.repetitions,
            minimumRevisions: minimums,
          },
          recount: false,
          now: options.now,
        })
      );
    }
    // Exactly one bounded advance per slice, last in the batch: it probes only this
    // slice's keys by primary key and its `RETURNING` row is the new staged count.
    statements.push(
      advanceStagedSlotsStatement(db, {
        requestId: request.id,
        cases: slice.map(slot => planSlotKey(plan, slot)),
        start,
        now: options.now,
      })
    );
    const batchResults = await db.batch(statements);
    if (!rechecking) budget -= slice.length;
    const lastRow = batchResults[batchResults.length - 1]?.results?.[0];
    const recounted =
      typeof lastRow === 'object' && lastRow !== null && 'staged_cases' in lastRow
        ? lastRow.staged_cases
        : undefined;
    if (typeof recounted === 'number' && Number.isSafeInteger(recounted)) {
      const reuseSuppressed =
        recounted <= start &&
        reuseStatement !== null &&
        Number(batchResults[reuseStatement.index]?.meta.changes ?? 0) < reuseStatement.count;
      if (reuseSuppressed && !rechecking) {
        // Evidence changed between the pass read and the guarded reuse INSERT. Re-read the
        // same slice once with fresh evidence: a vanished draw now aborts a quoted-reuse slot
        // or enqueues a measurement for a missing slot, so the cursor can still advance.
        recheckSize = slice.length;
        pairEvidence.clear();
        passWindowStart = start;
        // The recheck keeps the same slice width and the remaining budget still covers the
        // slots after it, so the pass window spans `slice.length + budget` from `start`.
        const recheckWindow = slice.length + budget;
        passWindowEnd = Math.min(total, start + recheckWindow);
        passFilters = buildPassFilters(start, recheckWindow);
        continue;
      }
      // No forward movement means this slice was not fully written (or another pass moved
      // the cursor): retrying the identical batch here can only repeat the same writes
      // until the budget is gone. Leave the rest to the next pass.
      if (recounted <= start) break;
      stagedCount = recounted;
    } else {
      // No row came back: the request stopped being `preparing` under us. Read the durable
      // count once and end this pass instead of re-running the same slice until the budget
      // is exhausted.
      stagedCount = await readStoredStagedCount(db, request.id, stagedCount);
      break;
    }
  }
  return {
    status: 'staged',
    staged: stagedCount,
    total,
    complete: stagedCount >= total,
  };
}

/**
 * Make a fully staged request dispatchable. The store requires the staged count to equal the
 * approved plan's case count, so activation is never derived from a partially written plan.
 */
async function activateIfFullyStaged(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  plan: PaidBenchmarkPlan,
  now?: number,
  /** The staged count a caller just read, so activation skips a duplicate aggregate scan. */
  stagedCount?: number
): Promise<PaidBenchmarkRequestRow> {
  if (request.status !== 'preparing') return request;
  let staged = stagedCount;
  if (staged === undefined)
    staged = await readStoredStagedCount(env.BENCH_DB, request.id, request.staged_cases);
  if (staged < planSlotCount(plan)) return request;
  // The activation UPDATE itself requires `staged_cases = plan_cases`, so a stale or
  // optimistic count can never activate a partially written plan.
  await env.BENCH_DB.batch(
    activatePaidBenchmarkRequestStatements(env.BENCH_DB, { requestId: request.id, now })
  );
  const activated = (await readPaidBenchmarkRequest(env.BENCH_DB, request.id)) ?? request;
  if (activated.status !== 'active') {
    if (activated.status !== 'preparing') invalidateCachedPlan(env.BENCH_DB, request.quote_id);
    return activated;
  }
  invalidateCachedPlan(env.BENCH_DB, request.quote_id);
  // Activation is what admits the pre-planned work: the paid run measures exactly the staged
  // slots of this explicitly confirmed request. Idempotent by its deterministic run id, so a
  // retryable failure is retried by the next reconcile instead of starting anything twice.
  await launchPaidRun(env, activated.id);
  return (await readPaidBenchmarkRequest(env.BENCH_DB, activated.id)) ?? activated;
}

/**
 * Start one paid request's run and classify a failure, so an `active` request can never sit
 * forever with no run and no reason.
 *
 * - `started`: a run exists for this request.
 * - `attached`: every pair is claimed by another live run (`pairs_claimed`); the cases are
 *   being measured and this request will reuse them. Not a failure.
 * - `retryable`: the launch threw. That is infrastructure (storage, queue wake), so the
 *   request stays `active` and the next reconcile retries the same deterministic run id.
 * - `failed`: the launcher declined to create the run for a reason retrying cannot fix. The
 *   request is failed with a non-retryable reason so the owner sees it.
 *
 * The launch is scoped to this request's own deterministic run id, so no sibling request's
 * funded work is touched by any of these outcomes.
 */
async function launchPaidRun(
  env: PaidBenchmarkEnv,
  requestId: string
): Promise<'started' | 'already_running' | 'attached' | 'retryable' | 'failed'> {
  let outcome: Awaited<ReturnType<typeof startPaidRequestRun>>;
  try {
    outcome = await startPaidRequestRun(env, requestId);
  } catch (error) {
    // Only a typed refusal of THIS request's frozen plan is permanent: the same plan will be
    // refused forever, so retrying only hides it. Missing config, a non-bot executor override
    // and storage faults are NOT this type, so they stay retryable until they are fixed.
    if (error instanceof BenchmarkPaidPlanError) {
      console.warn(
        JSON.stringify({
          event: 'benchmark_paid_run_config_refused',
          requestId,
          error: error.message,
        })
      );
      // The refusal is only visible if the row actually transitions. A failed write leaves the
      // request active with its durable work intact, so report retryable and let the next pass
      // retry both the write and the classification.
      const written = await env.BENCH_DB.batch(
        failPaidBenchmarkRequestStatements(env.BENCH_DB, {
          requestId,
          reason: error.message,
          retryable: false,
        })
      ).then(
        result => Number(result[0]?.meta.changes ?? 0) > 0,
        () => false
      );
      if (!written) {
        console.warn(JSON.stringify({ event: 'benchmark_paid_plan_refusal_unsaved', requestId }));
        return 'retryable';
      }
      return 'failed';
    }
    console.warn(
      JSON.stringify({
        event: 'benchmark_paid_run_start_failed',
        requestId,
        error: formatError(error).error,
      })
    );
    return 'retryable';
  }
  if (outcome.runId !== null)
    return outcome.skipped.includes('run_exists') ? 'already_running' : 'started';
  // The unavailable-plan close already failed the request durably, inside its own guard.
  if (outcome.skipped.includes('plan_unavailable')) return 'failed';
  // The stale-coverage close already failed the request durably with a fresh-estimate reason.
  if (outcome.skipped.includes('plan_coverage_lost')) return 'failed';
  if (outcome.skipped.includes('pairs_claimed')) return 'attached';
  // Every other skip is benign for this request: it is already settled (`nothing_left`,
  // `already_ready`), not live (`request_not_active` — including a request a reconcile guard
  // just failed, which is durable and terminal), already launched (`run_exists`), or waiting on
  // capacity (`queue_full`). None of them strand the request, so none of them is a failure — a
  // later reconcile resumes or the request settles on its own.
  return 'attached';
}

/**
 * Complete or fail a request whose every staged slot reached a terminal state, and queue the
 * pool-pin notification on the durable outbox. A fully reused request completes without ever
 * running anything; only a completed request pins anything.
 */
export async function finishPaidBenchmarkRequest(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  _plan: PaidBenchmarkPlan | null,
  options: {
    now?: number;
    /** Pre-read liveness snapshot when reconciling a batch of active requests. */
    liveness?: ActiveRequestLiveness;
    /** Pre-read own-run status paired with the liveness snapshot; undefined reads it. */
    runStatus?: string | null;
  } = {}
): Promise<PaidBenchmarkRequestRow | null> {
  if (request.status !== 'active') return request;
  // Stored plan_cases is the authority for how many display rows this request should have.
  // A row with no planned slots cannot be proven terminally unusable from liveness probes
  // alone, so leave it for the launcher instead of failing it with a false empty result.
  if (request.plan_cases <= 0) return request;
  // A partially staged request is not terminal: its missing slots still owe display rows,
  // so settle only once staging has reached the stored plan count.
  if (request.staged_cases < request.plan_cases) return request;
  // Canonical terminal/late-usable transitions propagate to display rows in the
  // transition builders themselves, so an active settle uses O(1) status existence
  // probes instead of syncing and grouping every staged row on every tick.
  let liveness = options.liveness ?? (await readActiveRequestLiveness(env.BENCH_DB, request.id));
  if (liveness.backfillQueued) {
    // A request still waiting in the one-time display backfill queue must repair its rows
    // before liveness decides its state, or a stale failed row could hide a usable result.
    await backfillPaidRequestDisplaysIfQueued(env.BENCH_DB, {
      requestId: request.id,
      now: options.now,
    });
    liveness = await readActiveRequestLiveness(env.BENCH_DB, request.id);
  }
  return settleActiveRequestFromLiveness(env, request, liveness, options);
}

/**
 * Settle one active request from an O(1) liveness snapshot. Returns the same `request` object
 * when nothing needed writing, and a freshly read row whenever it closed, settled or
 * completed the request.
 */
async function settleActiveRequestFromLiveness(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  liveness: { live: boolean; usable: boolean },
  options: { now?: number; runStatus?: string | null }
): Promise<PaidBenchmarkRequestRow | null> {
  if (liveness.live) {
    // The status read below is only a cheap gate: liveness may be stale by a settle that
    // also completed the run. The close therefore commits as one guarded batch that
    // re-proves the run is terminal, live rows remain after an in-batch sync, and no live
    // successor or recoverable pending output still owns a slot.
    const router = request.router === 'frontier' ? 'frontier' : 'efficient';
    const runId = paidRunIdForRequest(router, request.id);
    const run =
      options.runStatus !== undefined
        ? options.runStatus === null
          ? null
          : { status: options.runStatus }
        : await env.BENCH_DB.prepare('SELECT status FROM benchmark_runs WHERE id = ?')
            .bind(runId)
            .first<{ status: string }>();
    if (run === null || (run.status !== 'failed' && run.status !== 'completed')) return request;
    await env.BENCH_DB.batch(
      closeTerminalIncompletePaidRequestStatements(env.BENCH_DB, {
        requestId: request.id,
        router,
        runId,
        currentEngineIdentity: computeEngineIdentity('decider', router),
        reason: PAID_RUN_TERMINAL_INCOMPLETE_REASON,
        now: options.now,
      })
    );
    const closed = await readPaidBenchmarkRequest(env.BENCH_DB, request.id);
    if (closed?.status === 'failed') {
      invalidateCachedPlan(env.BENCH_DB, request.quote_id);
      return closed;
    }
    // The guard deferred (a live successor or a recoverable pending output), or the in-batch
    // sync settled the remaining rows. Only the latter may fall through to completion.
    const settled = await readActiveRequestLiveness(env.BENCH_DB, request.id);
    if (settled.live) return closed ?? request;
    return finishTerminalPaidRequest(env, closed ?? request, settled.usable, options);
  }
  return finishTerminalPaidRequest(env, request, liveness.usable, options);
}

/**
 * Complete or fail a request whose every display slot is terminal. Only a request with at
 * least one usable result completes and pins its plan; a fully unusable request fails with a
 * retryable fresh-estimate reason. No run exists to close here, so the decision has no race.
 */
async function finishTerminalPaidRequest(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  usable: boolean,
  options: { now?: number }
): Promise<PaidBenchmarkRequestRow | null> {
  invalidateCachedPlan(env.BENCH_DB, request.quote_id);
  if (usable) {
    await env.BENCH_DB.batch([
      ...completePaidBenchmarkRequestStatements(env.BENCH_DB, {
        requestId: request.id,
        now: options.now,
      }),
      enqueuePaidPoolPinsStatement(env.BENCH_DB, { requestId: request.id, now: options.now }),
    ]);
  } else {
    await env.BENCH_DB.batch(
      failPaidBenchmarkRequestStatements(env.BENCH_DB, {
        requestId: request.id,
        reason: 'No case produced a usable result.',
        retryable: true,
        now: options.now,
      })
    );
  }
  return readPaidBenchmarkRequest(env.BENCH_DB, request.id);
}

type StagePreparingOutcome =
  | { status: 'aborted'; reason: string }
  | { status: 'continued'; request: PaidBenchmarkRequestRow };

/**
 * Stage one bounded slice of a preparing request and activate it when that pass filled the
 * plan. A staging abort fails the request durably and reports why; the caller decides whether
 * that is a blocked start or a progress read.
 */
async function stageAndActivatePreparingRequest(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  plan: PaidBenchmarkPlan,
  options: { budgetSlots?: number; now?: number }
): Promise<StagePreparingOutcome> {
  const staged = await stagePaidBenchmarkRequest(env, request, plan, {
    budgetSlots: options.budgetSlots,
    now: options.now,
  });
  if (staged.status === 'aborted') {
    invalidateCachedPlan(env.BENCH_DB, request.quote_id);
    await env.BENCH_DB.batch(
      failPaidBenchmarkRequestStatements(env.BENCH_DB, {
        requestId: request.id,
        reason: staged.reason,
        retryable: true,
        now: options.now,
      })
    );
    return { status: 'aborted', reason: staged.reason };
  }
  return {
    status: 'continued',
    request: await activateIfFullyStaged(env, request, plan, options.now, staged.staged),
  };
}

/** Report a request's progress from its current durable state, settling a finished active one. */
async function describePaidBenchmarkProgress(
  env: PaidBenchmarkEnv,
  current: PaidBenchmarkRequestRow,
  plan: PaidBenchmarkPlan | null,
  options: { cursor?: string; now?: number }
): Promise<PaidBenchmarkProgress> {
  // Any other status is honestly reported from one atomic snapshot: its status, counts and
  // cases must agree while another invocation may be committing rows.
  if (current.status !== 'active')
    return readPaidBenchmarkProgress(env.BENCH_DB, {
      requestId: current.id,
      cursor: options.cursor,
    });
  let snapshotResult = await readPaidBenchmarkProgressSnapshot(env.BENCH_DB, {
    requestId: current.id,
    cursor: options.cursor,
  });
  let snapshot = snapshotResult.progress;
  if (snapshot.status !== 'active') return snapshot;
  const expectedTotal =
    current.plan_cases > 0 ? current.plan_cases : plan ? planSlotCount(plan) : 0;
  const countsTotal = (counts: Record<PaidBenchmarkCaseStatus, number>) =>
    PaidBenchmarkCaseStatusSchema.options.reduce((total, status) => total + counts[status], 0);
  // A zero-slot plan cannot be proven terminally unusable from liveness probes alone,
  // and a partially staged request still owes display rows for its missing slots; leave
  // both for the launcher, matching finishPaidBenchmarkRequest's guards.
  if (
    expectedTotal <= 0 ||
    current.staged_cases < current.plan_cases ||
    countsTotal(snapshot.counts) < expectedTotal
  )
    return snapshot;
  // Settle from repaired rows when this request is still in the migration backfill queue,
  // so a stale failed display row can never fail a request that already has a usable result.
  if (snapshotResult.displayBackfillQueued) {
    await backfillPaidRequestDisplaysIfQueued(env.BENCH_DB, {
      requestId: current.id,
      now: options.now,
    });
    snapshotResult = await readPaidBenchmarkProgressSnapshot(env.BENCH_DB, {
      requestId: current.id,
      cursor: options.cursor,
    });
    snapshot = snapshotResult.progress;
    if (snapshot.status !== 'active') return snapshot;
    if (countsTotal(snapshot.counts) < expectedTotal) return snapshot;
  }
  const { queued, running, reused, done } = snapshot.counts;
  const settled = await settleActiveRequestFromLiveness(
    env,
    current,
    { live: queued + running > 0, usable: done + reused > 0 },
    { now: options.now }
  );
  // No write was needed: the snapshot is still exact, so the live poll answers it as-is. A
  // settle that did write is reported from a fresh atomic read of the committed rows.
  if (settled === current) return snapshot;
  return readPaidBenchmarkProgress(env.BENCH_DB, {
    requestId: current.id,
    cursor: options.cursor,
  });
}

/**
 * Read a request's progress, advancing its durable continuation first: stage the next slice,
 * activate once fully staged, and settle when every slot is terminal. This never creates a
 * request; it only continues one the owner already confirmed.
 */
export async function progressFor(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  plan: PaidBenchmarkPlan | null,
  options: { cursor?: string; budgetSlots?: number; now?: number }
): Promise<PaidBenchmarkProgress> {
  let current = request;
  if (current.status === 'preparing') {
    if (!plan)
      return readPaidBenchmarkProgress(env.BENCH_DB, {
        requestId: current.id,
        cursor: options.cursor,
      });
    const outcome = await stageAndActivatePreparingRequest(env, current, plan, {
      budgetSlots: options.budgetSlots,
      now: options.now,
    });
    current =
      outcome.status === 'aborted'
        ? ((await readPaidBenchmarkRequest(env.BENCH_DB, current.id)) ?? current)
        : outcome.request;
  }
  return describePaidBenchmarkProgress(env, current, plan, options);
}

/** The quoted alias targets must still resolve to what the quote priced. */
async function aliasesStillConfirmed(
  env: PaidBenchmarkEnv,
  plan: PaidBenchmarkPlan,
  fetchImpl: typeof fetch
): Promise<boolean | null> {
  if (plan.aliases.length === 0) return true;
  let catalog;
  try {
    catalog = await fetchBenchmarkModelCatalog(
      { KILO_WEB_API_BASE_URL: env.KILO_WEB_API_BASE_URL },
      fetchImpl,
      { bypassCache: true }
    );
  } catch {
    return null;
  }
  return plan.aliases.every(
    alias => catalogModelVariants(catalog, alias.model)?.model === alias.target
  );
}

async function startPaidBenchmark(
  env: PaidBenchmarkEnv,
  input: {
    quoteId: string;
    actorUserId: string;
    ownerType: 'user' | 'org';
    ownerId: string;
    routerId: string;
    poolSlug: string;
    poolVersion: string;
    context: CustomRouterBenchmarkContext;
  },
  options: { fetchImpl?: typeof fetch; now?: number } = {}
): Promise<PaidBenchmarkStartResult> {
  const db = env.BENCH_DB;
  const fetchImpl = options.fetchImpl ?? fetch;
  let now = options.now ?? Date.now();
  const owner = ownerOf(input.ownerType, input.ownerId);
  const quote = await readPaidBenchmarkQuote(db, input.quoteId);
  if (!quote) return { status: 'quote_mismatch', reason: 'quote_not_found' };
  if (
    quote.owner_type !== owner.ownerType ||
    quote.owner_id !== owner.ownerId ||
    quote.router_id !== input.routerId
  )
    return { status: 'quote_mismatch', reason: 'quote_not_owned' };
  const plan = decodePlan(quote.plan);
  if (!plan || plan.engineIdentity !== quote.engine_identity)
    return { status: 'quote_mismatch', reason: 'plan_unreadable' };
  if (planSlotCount(plan) !== quote.plan_cases)
    return { status: 'quote_mismatch', reason: 'plan_cases_changed' };
  // Identity only: `pool_version` is `customRouterPoolIdentity`, a hash of exactly the
  // measurement identity (base router, default entry, and each entry's model / measuredAs /
  // provider / variants, sorted by entry key). Owner and router id are NOT part of it; they
  // are checked independently above, before this comparison. It deliberately excludes
  // `servingPin`, pricing, capabilities and `updated_at`, so a settlement publishing a pin
  // (or a no-op client re-registration) no longer invalidates a valid quote. The raw
  // context is still stored for progress and table reads; comparing it here would make a
  // pin-only write read as `pool_changed`. A genuine alias → concrete move changes the
  // identity, so that mismatch is preserved.
  if (quote.pool_version !== input.poolVersion)
    return { status: 'quote_mismatch', reason: 'pool_changed' };
  // The project id is frozen in the plan; the authenticated slug and router must still derive
  // exactly it, so a replayed quote can never attribute usage to another pool's project.
  if (
    plan.projectId !==
    benchmarkProjectId({
      scope: input.ownerType,
      slug: input.poolSlug,
      routerId: input.routerId,
    })
  )
    return { status: 'quote_mismatch', reason: 'project_changed' };
  if (quote.engine_identity !== computeEngineIdentity('decider', plan.router))
    return { status: 'quote_mismatch', reason: 'engine_changed' };

  // A retry of the same click reconciles the durable intent instead of starting again.
  if (quote.started_request_id) {
    const existing = await readPaidBenchmarkRequest(db, quote.started_request_id);
    if (!existing || !requestOwnedBy(existing, owner, input.routerId))
      return { status: 'quote_mismatch', reason: 'quote_already_used' };
    return {
      status: 'started',
      request: await progressFor(env, existing, plan, { now }),
    };
  }
  if (Date.parse(quote.expires_at) <= now) return { status: 'quote_expired' };

  const aliases = await aliasesStillConfirmed(env, plan, fetchImpl);
  if (aliases === null)
    return {
      status: 'blocked',
      reason: 'Benchmark model catalog is unavailable.',
      retryable: true,
    };
  if (!aliases) return { status: 'quote_mismatch', reason: 'alias_moved' };
  // A pin-move quote's whole promise is that every pair is already served. If that ready
  // evidence disappeared after the quote, refuse before consuming the quote so the owner
  // neither spends nor pins onto a target with no usable measurement; a fresh estimate is the
  // only way forward. This reads the plan's own pairs and creates no measurement.
  if (isPinOnlyPlan(plan) && !(await readServingPairsStillReady(db, plan)))
    return { status: 'blocked', reason: SERVING_EVIDENCE_GONE_REASON, retryable: true };

  // The catalog and evidence reads can outlast the quote, so the click is judged at the time the
  // quote is consumed.
  now = options.now ?? Date.now();
  if (Date.parse(quote.expires_at) <= now) return { status: 'quote_expired' };

  const requestId = crypto.randomUUID();
  const created = await db.batch(
    startPaidBenchmarkRequestStatements(db, {
      quoteId: quote.id,
      requestId,
      actorUserId: input.actorUserId,
      now,
    })
  );
  const consumed = Number(created[0]?.meta.changes ?? 0) > 0;
  const inserted = Number(created[1]?.meta.changes ?? 0) > 0;
  if (!consumed || !inserted) {
    // Two explicit clicks of the same quote race here. The loser must behave like a retry of
    // the winner, not like a failure: same owner and router returns the same request, and a
    // competing quote in another live request is reported as an active conflict without
    // consuming that request's quote.
    const reread = await readPaidBenchmarkQuote(db, quote.id);
    if (!reread) return { status: 'quote_mismatch', reason: 'quote_not_found' };
    if (reread.started_request_id) {
      const winner = await readPaidBenchmarkRequest(db, reread.started_request_id);
      if (winner && requestOwnedBy(winner, owner, input.routerId))
        return {
          status: 'started',
          request: await progressFor(env, winner, plan, { now }),
        };
      return {
        status: 'blocked',
        reason: 'Another request already used this estimate.',
        retryable: false,
      };
    }
    if (Date.parse(reread.expires_at) <= now) return { status: 'quote_expired' };
    // This pool already has a live request (one live-request slot per pool): another tab, or
    // a quote taken before that request existed. Report it as such and continue it — staging
    // that request is the only useful work, and nothing new is created, priced or charged.
    // It continues with its OWN frozen plan: the second start's quote may name a different
    // case set, and staging the live request against it would abort work the owner approved.
    const live = await readLiveRequest(db, owner, input.routerId);
    if (live) {
      const liveQuote = await readPaidBenchmarkQuote(db, live.quote_id);
      const livePlan = liveQuote ? decodePlan(liveQuote.plan) : null;
      if (!livePlan) return { status: 'quote_mismatch', reason: 'live_plan_unreadable' };
      return {
        status: 'started',
        request: await progressFor(env, live, livePlan, { now }),
        alreadyInProgress: true,
      };
    }
    return { status: 'quote_mismatch', reason: 'quote_not_consumed' };
  }

  const request = await readPaidBenchmarkRequest(db, requestId);
  if (!request)
    return { status: 'blocked', reason: 'Benchmark request was not stored.', retryable: true };
  const outcome = await stageAndActivatePreparingRequest(env, request, plan, {
    budgetSlots: STAGE_BUDGET_SLOTS,
    now,
  });
  if (outcome.status === 'aborted')
    return { status: 'blocked', reason: outcome.reason, retryable: true };
  return {
    status: 'started',
    request: await describePaidBenchmarkProgress(env, outcome.request, plan, { now }),
  };
}

async function pausePaidBenchmark(
  env: PaidBenchmarkEnv,
  input: {
    ownerType: 'user' | 'org';
    ownerId: string;
    routerId: string;
    requestId?: string;
    now?: number;
    fetchImpl?: typeof fetch;
  }
): Promise<PaidBenchmarkProgress> {
  const owner = ownerOf(input.ownerType, input.ownerId);
  // A pool-edit/delete fence does not know the request id: it pauses the owner's latest
  // request for this router. This read path never stages or advances a plan — it resolves the
  // row and pauses it atomically (or reports nothing live), which is exactly what the web
  // needs before committing an edit.
  const request = input.requestId
    ? await readPaidBenchmarkRequest(env.BENCH_DB, input.requestId)
    : await readLatestRequest(env.BENCH_DB, owner, input.routerId);
  if (!request || !requestOwnedBy(request, owner, input.routerId)) return { status: 'empty' };
  // Nothing live to pause: the caller's fence is satisfied ("pause either paused it or
  // there was nothing active") and no D1 plan or case row is touched.
  if (!isPaidBenchmarkActiveRequestStatus(request.status)) return { status: 'empty' };
  invalidateCachedPlan(env.BENCH_DB, request.quote_id);
  await env.BENCH_DB.batch(
    pausePaidBenchmarkRequestStatements(env.BENCH_DB, {
      requestId: request.id,
      reason: 'owner',
      now: input.now,
    })
  );
  // The pause is already committed: the store fenced the payer set and wrote the durable
  // cancellation intents in the same batch. Signalling the live runner is best effort: the
  // scheduler's narrow delivery touches nothing but `cancelDeciderCase`, so it cannot start a
  // job, and a container failure only defers the intent for the next pass. A delivery error
  // therefore never fails the committed pause.
  try {
    await deliverPaidCaseCancellations(env, { requestId: request.id });
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'benchmark_paid_pause_cancel_delivery_failed',
        requestId: request.id,
        error: formatError(error).error,
      })
    );
  }
  return readPaidBenchmarkProgress(env.BENCH_DB, { requestId: request.id });
}

/**
 * Reconcile native usage receipts for a bounded set of admitted model requests.
 *
 * A model request is admitted before inference, so a usage id can be deferred while the
 * native writer commits. This pass asks the authoritative primary gateway read for exactly
 * those ids: `recorded` is written to D1 as an accounting receipt (`acceptPaidModelRequest
 * UsageStatements`, idempotent per usage id); `pending` is left pending and disclosed, never
 * treated as free and never retried as a second charge. A receipt whose identity or amount
 * does not match the signed assignment is refused rather than booked.
 */
export async function reconcilePaidUsageReceipts(
  // Reads only these bindings, so a caller can pass its own narrower Worker env.
  env: UsageReceiptsEnv,
  options: {
    limit?: number;
    fetchImpl?: typeof fetch;
    now?: number;
    /** Exact model requests to inspect (the bounded per-payer path); omitted = fair scan. */
    modelRequestIds?: readonly string[];
    /** Sub-second re-read delays after a pending first read; `[]` reads exactly once per pass. */
    pollDelaysMs?: readonly number[];
    /** Caller's abort, e.g. a disconnected request: stops the pass, including awaits. */
    signal?: AbortSignal;
    /** Hard wall-clock budget for this pass, awaited reads included. */
    deadline?: number;
    /** The invocation that owns this pass, so a bundle revalidation can outlive it. */
    ctx?: SecretsExecutionContext;
  } = {}
): Promise<{ recorded: number; pending: number; mismatched: number }> {
  const db = env.BENCH_DB;
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  // Fairness without a new lifecycle clock: `updated_at` is reused as "last inspected" and
  // is advanced after a row is looked at (never on lifecycle transitions alone), so the scan
  // is least-recently-checked first with a stable id tie-break. Continued new work cannot
  // starve an older unresolved receipt, and every inspected row — booked, pending,
  // mismatched or outage-skipped — moves to the back of the queue exactly once per pass.
  const scopedIds = options.modelRequestIds;
  const admitted = scopedIds
    ? await db
        .prepare(
          `SELECT * FROM paid_model_requests
          WHERE state = 'admitted' AND usage_id IS NOT NULL AND assignment_id IS NOT NULL
            AND id IN (${scopedIds.map(() => '?').join(', ')})
          ORDER BY updated_at, id LIMIT ?`
        )
        .bind(...scopedIds, limit)
        .all<AdmittedReceiptRow>()
    : await db
        .prepare(
          `SELECT * FROM paid_model_requests
          WHERE state = 'admitted' AND usage_id IS NOT NULL AND assignment_id IS NOT NULL
          ORDER BY updated_at, id LIMIT ?`
        )
        .bind(limit)
        .all<AdmittedReceiptRow>();
  return reconcileAdmittedUsageReceipts(env, admitted.results, {
    fetchImpl: options.fetchImpl,
    now: options.now,
    pollDelaysMs: options.pollDelaysMs,
    signal: options.signal,
    deadline: options.deadline,
    ctx: options.ctx,
  });
}

async function reconcileAdmittedUsageReceipts(
  env: UsageReceiptsEnv,
  admittedRows: readonly AdmittedReceiptRow[],
  options: {
    fetchImpl?: typeof fetch;
    now?: number;
    pollDelaysMs?: readonly number[];
    signal?: AbortSignal;
    deadline?: number;
    ctx?: SecretsExecutionContext;
  }
): Promise<{ recorded: number; pending: number; mismatched: number }> {
  const db = env.BENCH_DB;
  const summary = { recorded: 0, pending: 0, mismatched: 0 };
  if (admittedRows.length === 0) return summary;
  // The native writer commits the usage row in a deferred task after the response body
  // closes, so a first miss is `pending`, not free. Poll a bounded few times — bounded by the
  // caller's abort and budget too, so this never outlives the request that asked for it and
  // never sleeps past its deadline. Recorded receipts are accumulated across reads and only
  // the still-unresolved usage ids are requested again, so a later partial response or
  // outage can never discard a receipt an earlier read already confirmed.
  const usageIds = [...new Set(admittedRows.map(row => row.usage_id))];
  const fetchImpl = options.fetchImpl ?? fetch;
  const readOptions = { signal: options.signal, deadline: options.deadline };
  const remainingMs = () => (options.deadline ?? Number.POSITIVE_INFINITY) - Date.now();
  const spent = () => options.signal?.aborted === true || remainingMs() <= 0;
  const recordedByUsageId = new Map<string, BenchmarkUsageReceipt>();
  const unresolvedUsageIds = () => usageIds.filter(usageId => !recordedByUsageId.has(usageId));
  const absorb = (receipts: readonly BenchmarkUsageReceipt[]) => {
    for (const receipt of receipts) {
      // A recorded receipt with `microdollars: 0` is real: the gateway writes exactly that for
      // an admitted call the provider answered with a definitive error, and booking it is what
      // clears the payer's outstanding permit. Only a missing/pending row stays unresolved.
      if (receipt.status === 'recorded' && receipt.microdollars !== null)
        recordedByUsageId.set(receipt.usageId, receipt);
    }
  };
  let everRead = false;
  let readFailed = false;
  const first = await readUsageReceipts(env, usageIds, fetchImpl, readOptions, options.ctx);
  if (first === null) readFailed = true;
  else {
    everRead = true;
    absorb(first);
  }
  for (const delayMs of options.pollDelaysMs ?? RECEIPT_POLL_DELAYS_MS) {
    if (readFailed) break;
    if (spent()) break;
    const pendingUsageIds = unresolvedUsageIds();
    if (pendingUsageIds.length === 0) break;
    if (delayMs > 0) {
      const slept = Promise.withResolvers<void>();
      setTimeout(slept.resolve, Math.min(delayMs, Math.max(1, remainingMs())));
      await slept.promise;
      if (spent()) break;
    }
    const reread = await readUsageReceipts(
      env,
      pendingUsageIds,
      fetchImpl,
      readOptions,
      options.ctx
    );
    if (reread === null) {
      // Keep every recorded receipt already accumulated; stop retrying this pass.
      readFailed = true;
      break;
    }
    everRead = true;
    absorb(reread);
  }
  const inspectedIds = admittedRows.map(row => row.id);
  const inspectionClockStatement = () =>
    db
      .prepare(
        `UPDATE paid_model_requests SET updated_at = ?
        WHERE id IN (${inspectedIds.map(() => '?').join(', ')}) AND state = 'admitted'`
      )
      .bind(new Date(options.now ?? Date.now()).toISOString(), ...inspectedIds);
  let pendingReceiptWrites: D1PreparedStatement[][] = [];
  const flushReceiptWrites = async (includeInspectionClock: boolean) => {
    if (pendingReceiptWrites.length === 0 && !includeInspectionClock) return;
    const statements: D1PreparedStatement[] = [];
    const insertOffsets: number[] = [];
    for (const group of pendingReceiptWrites) {
      insertOffsets.push(statements.length);
      statements.push(...group);
    }
    // Every inspected row is advanced exactly once at the end of this pass, whatever its
    // outcome, so the next pass starts with the rows this one did not reach. Only the
    // inspection clock moves; the row's lifecycle state and the store's own `updated_at`
    // ordering for settlement are untouched (receipt writes set their own timestamp).
    if (includeInspectionClock) statements.push(inspectionClockStatement());
    if (statements.length === 0) {
      pendingReceiptWrites = [];
      return;
    }
    const results = await db.batch(statements);
    // Each statement group starts with its idempotent INSERT; count only a receipt the store
    // actually wrote, so a replay or a stale row stays pending instead of being reported new.
    for (const offset of insertOffsets) {
      if (Number(results[offset]?.meta.changes ?? 0) > 0) summary.recorded += 1;
      else summary.pending += 1;
    }
    pendingReceiptWrites = [];
  };
  if (!everRead) {
    // The receipt read is unavailable: nothing is booked and nothing is free, but every row
    // this pass looked at is still advanced so an outage cannot pin the scan to one window.
    await flushReceiptWrites(true);
    return summary;
  }
  const byUsageId = recordedByUsageId;
  for (const row of admittedRows) {
    const receipt = byUsageId.get(row.usage_id);
    // A recorded receipt with `microdollars: 0` is real; a missing/pending row is not free.
    if (!receipt || receipt.status !== 'recorded' || receipt.microdollars === null) {
      // Not a payment refusal and not free: the row stays admitted and its receipt is never
      // written, so a late native write still books later and the case is never charged twice
      // or declared unfunded. Paused requests keep their receipts recoverable.
      summary.pending += 1;
      continue;
    }
    if (row.assignment_id === null) {
      // No assignment id means the store never finished selecting this attempt: it cannot be
      // booked, and it must not be reported as recorded.
      summary.pending += 1;
      continue;
    }
    const platformCovered = row.platform_covered === 1;
    // Exact association: the native row must be the signed payer (or the run's platform
    // organization), the frozen project, and the concrete model this call requested. A
    // mismatch is an anomaly to surface, never a booking. A row without a stamped project
    // cannot pass the store's own gate, so it is reported, not booked.
    if (row.project_id === null) {
      summary.mismatched += 1;
      continue;
    }
    const platformOrgId = platformCovered ? row.platform_organization_id : null;
    const expectedPayerType: BenchmarkPayerType | null = platformCovered
      ? 'organization'
      : row.owner_type;
    const expectedPayerId = platformCovered ? platformOrgId : row.owner_id;
    if (
      platformCovered &&
      (platformOrgId === null || row.project_id !== BENCHMARK_PLATFORM_PROJECT_ID)
    ) {
      summary.mismatched += 1;
      continue;
    }
    if (expectedPayerType === null || expectedPayerId === null) {
      summary.mismatched += 1;
      continue;
    }
    if (
      receipt.payerType !== expectedPayerType ||
      receipt.payerId !== expectedPayerId ||
      receipt.projectId !== row.project_id ||
      // The gateway writes `requested_model` lower-cased (llm-proxy.ts), while the signed
      // concrete model keeps its catalog casing. Compare against the writer's own form; the
      // exact D1 fence below still receives the raw signed `row.model`.
      receipt.requestedModel !== row.model.toLowerCase()
    ) {
      summary.mismatched += 1;
      continue;
    }
    if (pendingReceiptWrites.length >= USAGE_RECEIPT_BATCH_ROWS) await flushReceiptWrites(false);
    pendingReceiptWrites.push(
      acceptPaidAttemptUsageStatements(db, {
        // The store keys receipts by the gateway assignment id, not the model request id.
        assignmentId: row.assignment_id,
        usageId: row.usage_id,
        microdollars: receipt.microdollars,
        expected: {
          owner: {
            ownerType: platformCovered ? 'organization' : expectedPayerType,
            ownerId: expectedPayerId,
          },
          model: row.model,
          variant: row.variant,
          caseId: row.case_id,
          generation: row.generation,
          projectId: row.project_id,
          // The store's covered branch compares the signed paying organization exactly;
          // omitting it makes every covered receipt match zero rows and never book.
          platformOrganizationId: platformCovered ? platformOrgId : null,
        },
        now: options.now,
      })
    );
  }
  await flushReceiptWrites(true);
  return summary;
}

/**
 * Reconcile the receipts of one payer, right before a fresh admission decision.
 *
 * The cron pass is not enough on its own: a payer's immediate next model call must see the
 * native balance its previous call already committed in PostgreSQL, or the store refuses the
 * next permit while the receipt is still pending locally. This is the same typed matcher and
 * the same store gate as the cron pass, scoped to one owner and bounded by `limit` — no global
 * scan, and nothing is booked that the receipt read does not report as `recorded`.
 */
export async function reconcilePaidPayerReceipts(
  // Only the bindings this path actually uses, so a caller can pass its own Worker env
  // without casting to this worker's full `Env`.
  env: UsageReceiptsEnv,
  input: {
    ownerType: BenchmarkPayerType;
    ownerId: string;
    limit?: number;
    fetchImpl?: typeof fetch;
    now?: number;
    /** Caller's abort: a disconnected request must not keep reading receipts. */
    signal?: AbortSignal;
    /** Hard wall-clock budget for this pass, the native read included. */
    deadline?: number;
    /** The invocation that owns this pass, so a bundle revalidation can outlive it. */
    ctx?: SecretsExecutionContext;
  }
): Promise<{ recorded: number; pending: number; mismatched: number }> {
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 20);
  const admitted = await env.BENCH_DB.prepare(
    `SELECT * FROM paid_model_requests
    WHERE state = 'admitted' AND usage_id IS NOT NULL AND assignment_id IS NOT NULL
      AND owner_type = ? AND owner_id = ?
    ORDER BY updated_at, id LIMIT ?`
  )
    .bind(input.ownerType, input.ownerId, limit)
    .all<AdmittedReceiptRow>();
  if (admitted.results.length === 0) return { recorded: 0, pending: 0, mismatched: 0 };
  return reconcileAdmittedUsageReceipts(env, admitted.results, {
    fetchImpl: input.fetchImpl,
    now: input.now,
    pollDelaysMs: PAID_RECEIPT_ADMISSION_POLL_DELAYS_MS,
    signal: input.signal,
    deadline: input.deadline,
    ctx: input.ctx,
  });
}

/** The authoritative receipt read (primary), or null when it cannot be reached. */
async function readUsageReceipts(
  env: UsageReceiptsEnv,
  usageIds: readonly string[],
  fetchImpl: typeof fetch,
  limits: { signal?: AbortSignal; deadline?: number } = {},
  ctx?: SecretsExecutionContext
): Promise<BenchmarkUsageReceipt[] | null> {
  // The read itself is bounded by the caller's abort *and* whatever budget is left, so a slow
  // native read cannot outlive the request that asked for it. Without a caller budget the
  // original 10 s ceiling still applies.
  const remaining = (limits.deadline ?? Date.now() + 10_000) - Date.now();
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(10_000, remaining)));
  const signal = limits.signal ? AbortSignal.any([limits.signal, timeout]) : timeout;
  const result = await postWebInternalJson<BenchmarkUsageReceiptResponse>(env, {
    path: BENCHMARK_USAGE_RECEIPTS_PATH,
    scope: STS_WEB_USAGE_RECEIPTS_READ,
    body: { usageIds },
    schema: BenchmarkUsageReceiptResponseSchema,
    failureEvent: 'benchmark_paid_usage_receipts_read_failed',
    failureContext: { usageCount: usageIds.length },
    logCredentialUnavailable: false,
    fetchImpl,
    ctx,
    signal,
  });
  return result.ok ? result.data.receipts : null;
}

/**
 * Stop the requests a typed payer refusal actually exhausted — and only those.
 *
 * Called by the runner's unfunded branch (and by the cron pass), in the same worker turn as
 * the run stop. A plan is paused with `no_funds` only when **every** case it still has
 * queued or running was refused and no other active request still pays that case run: a case
 * shared with a funded payer keeps running, and unrelated models/pools are untouched.
 *
 * Just-in-time billing means there is no hold to return: already-billed usage stays on the
 * request as its charged total, and no outbox release is written. A pause here is a billing
 * pause, distinct from an owner pause and from any infrastructure or receipt-pending state.
 */
/**
 * Stop the exact unfunded case slots a typed payer refusal exhausted.
 *
 * Delegates to the store's canonical `pausePaidUnfundedCaseStatements`: it needs the exact
 * case run generation (executor run/token) and a stable transition id, and it owns every
 * write in one batch — the case run stops only if no other active request pays it, that
 * request's case row is marked `paused` with the billing reason, and a request with no
 * remaining funded live case is paused as `no_funds`. Earlier charges and partial readiness
 * are preserved; nothing here closes, cancels or refunds.
 *
 * The caller supplies only the case keys the runner observed; `reason` keeps the caller's
 * typed code for the progress row, while the request-level pause reason stays `no_funds`.
 */
export async function pauseUnfundedPaidRequests(
  env: PaidBenchmarkEnv,
  input: {
    refusedCases: readonly {
      engineIdentity: string;
      model: string;
      variant: string;
      rep: number;
      caseId: string;
      /** The plan that could not pay; its own staged rows never count as an alternative. */
      funderRequestId: string;
    }[];
    reason: string;
    now?: number;
  }
): Promise<{ paused: string[]; kept: string[] }> {
  const db = env.BENCH_DB;
  const now = input.now ?? Date.now();
  const result = { paused: [] as string[], kept: [] as string[] };
  for (const refused of input.refusedCases) {
    const key = {
      engineIdentity: refused.engineIdentity,
      model: refused.model,
      variant: refused.variant,
      rep: refused.rep,
      caseId: refused.caseId,
    };
    // The canonical transition acts on one exact generation, so read the run first. A slot
    // that is no longer running (already settled, cancelled or paused) is not ours to stop.
    const run = await readPaidCaseRun(db, key);
    if (!run || run.status !== 'running' || !run.executor_run_id || !run.executor_token) continue;
    const generation = {
      runId: run.executor_run_id,
      token: run.executor_token,
      generation: run.generation,
    };
    // One stable transition id per (slot, generation): a replay of the same refusal is the
    // same stop, so the store's guarded statements change nothing the second time.
    const transitionId = `unfunded:${paidCaseRunId(key)}:${generation.generation}`;
    const batch = await db.batch(
      // The store's canonical pause reason is `no_funds`: it is what the request-level
      // guard matches to decide whether this plan still owns the slot. The runner's typed
      // refusal code is a diagnostic, not a D1 state value.
      pausePaidUnfundedCaseStatements(db, {
        key,
        generation,
        reason: 'no_funds',
        funderRequestId: refused.funderRequestId,
        transitionId,
        now,
      })
    );
    const outcome = paidUnfundedStopOutcome(batch);
    if (outcome.paused.length > 0 || outcome.kept.length > 0)
      console.log(
        JSON.stringify({
          event: 'benchmark_paid_case_unfunded_paused',
          caseId: refused.caseId,
          code: input.reason,
          paused: outcome.paused,
          kept: outcome.kept,
          caseRun: outcome.caseRun,
        })
      );
    for (const requestId of outcome.paused)
      if (!result.paused.includes(requestId)) result.paused.push(requestId);
    for (const requestId of outcome.kept)
      if (!result.kept.includes(requestId)) result.kept.push(requestId);
  }
  return result;
}

/**
 * Continue every live paid request: stage more slots, activate a fully staged one, settle a
 * finished one, and close a request that was never activated. It never creates a request, so
 * no retry, schedule or pool edit can start spending.
 */
export async function reconcilePaidBenchmarkRequests(
  env: PaidBenchmarkEnv,
  options: { now?: number; fetchImpl?: typeof fetch; ctx?: SecretsExecutionContext } = {}
): Promise<{
  staged: number;
  completed: string[];
  failed: string[];
  closed: string[];
  receipts: { recorded: number; pending: number; mismatched: number };
}> {
  const db = env.BENCH_DB;
  const now = options.now ?? Date.now();
  const summary = {
    staged: 0,
    completed: [] as string[],
    failed: [] as string[],
    closed: [] as string[],
  };
  // Drain the bounded one-time display backfill queue first, so migrated live requests have
  // repaired display rows before reconciliation decides their state. A queue fault is
  // infrastructure, not evidence about any request: log it and keep reconciling so one bad
  // row or read can never abort the rest of the tick.
  try {
    await drainPaidDisplayBackfill(db, { now });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'benchmark_paid_display_backfill_drain_failed',
        error: formatError(error).error,
      })
    );
  }
  // Expired unstarted quotes across all owners can never be confirmed; reap a bounded page
  // every tick. A cleanup fault is infrastructure, not evidence about any request, so log it
  // and keep reconciling.
  try {
    await deleteExpiredPaidBenchmarkQuotes(db, { before: now, limit: 500 });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'benchmark_paid_quote_expiry_failed',
        error: formatError(error).error,
      })
    );
  }
  // Preparing requests are served stalest-first: the request that has gone longest without
  // staging a slot is the one this tick offers budget to, so a request can never be starved
  // behind newer work. Active requests are served in their own pass (they stage nothing), and
  // the scan is bounded to keep one invocation's query count predictable; the stalest-first
  // order is what makes that bound fair.
  const [preparingRows, activeRows] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM paid_benchmark_requests
        WHERE status = 'preparing'
        ORDER BY COALESCE(last_staged_at, created_at), id
        LIMIT ${CRON_STAGE_MAX_REQUESTS_PER_TICK}`
      )
      .all<PaidBenchmarkRequestRow>(),
    db
      .prepare(
        `SELECT * FROM paid_benchmark_requests
        WHERE status = 'active'
        ORDER BY updated_at, id LIMIT ${CRON_STAGE_MAX_REQUESTS_PER_TICK}`
      )
      .all<PaidBenchmarkRequestRow>(),
  ]);
  // One tick's staging is hard-capped and divided over the requests that still need slots: the
  // scan above already returns at most `CRON_STAGE_MAX_REQUESTS_PER_TICK` rows, so its length is
  // the served count, and a fully staged request takes no budget, so counting it would dilute a
  // wide plan's share for no gain. A request the tick cannot reach waits for the next one, which
  // serves it first because the scan is stalest-first.
  const staging = preparingRows.results.filter(row => row.staged_cases < row.plan_cases).length;
  const offered = Math.floor(CRON_STAGE_BUDGET_SLOTS / Math.max(1, staging));
  let remainingStageBudget = CRON_STAGE_BUDGET_SLOTS;
  // The frozen plans are read in byte-bounded chunks rather than all at once: a wide pool's
  // plan is hundreds of KB of JSON, and 100 of them in one query would be tens of MB against
  // D1's result limit and the Worker's memory. A chunk is decoded and processed one request at
  // a time, then dropped.
  //
  // A read fault here is infrastructure, not evidence about any request: it must neither close
  // a request nor abort the pass. Chunking from request metadata is synchronous and best-effort
  // (on an unexpected failure staging waits a tick), and a failed chunk read leaves that
  // chunk's requests untouched for the next tick while the remaining chunks, the billing drain
  // and the receipts still run.
  // Only preceding requests need their frozen plan JSON. Active requests settle from
  // stored plan_cases and O(1) status probes, so their quote blobs are never read/decoded.
  const served = preparingRows.results;
  const cachedPlans = new Map<string, PaidBenchmarkPlan | null>();
  for (const request of served)
    if (!cachedPlans.has(request.quote_id))
      cachedPlans.set(request.quote_id, getCachedPlan(db, request.quote_id));
  let chunks: PaidBenchmarkRequestRow[][];
  try {
    const estimates = new Map<string, number>();
    for (const request of served) {
      if (cachedPlans.get(request.quote_id)) continue;
      if (!estimates.has(request.quote_id))
        estimates.set(request.quote_id, estimatePlanBytes(request));
    }
    chunks = planReadChunks(served, estimates);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'benchmark_paid_plan_sizes_failed',
        requests: served.length,
        error: formatError(error).error,
      })
    );
    chunks = [];
  }
  const reconcileSafely = async (
    request: PaidBenchmarkRequestRow,
    plan: PaidBenchmarkPlan | null,
    offeredSlots: number,
    active?: { liveness: ActiveRequestLiveness; runStatus: string | null }
  ) => {
    // One request's failure must never abort the tick for the others: a read fault, an
    // unexpected throw or an unreadable plan is that request's problem, logged and left for
    // the next tick, while every other live request still activates and settles.
    try {
      await reconcileOnePaidRequest(env, request, {
        now,
        summary,
        plan,
        offeredSlots,
        activeLiveness: active?.liveness,
        activeRunStatus: active?.runStatus,
        takeStageBudget: (wanted: number) => {
          const granted = Math.min(wanted, Math.max(0, remainingStageBudget));
          remainingStageBudget -= granted;
          return granted;
        },
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'benchmark_paid_request_reconcile_failed',
          requestId: request.id,
          error: formatError(error).error,
        })
      );
    }
  };
  for (const chunk of chunks) {
    const uncached = chunk.filter(request => !cachedPlans.get(request.quote_id));
    let plans = new Map<string, string>();
    if (uncached.length > 0) {
      try {
        plans = await readPlans(db, uncached);
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'benchmark_paid_plan_read_failed',
            requests: chunk.map(request => request.id),
            error: formatError(error).error,
          })
        );
        continue;
      }
    }
    const decoded = new Map<string, PaidBenchmarkPlan | null>();
    for (const request of chunk) {
      const cached = cachedPlans.get(request.quote_id);
      if (cached) {
        decoded.set(request.id, cached);
        continue;
      }
      const planJson = plans.get(request.quote_id);
      if (planJson === undefined) decoded.set(request.id, null);
      else decoded.set(request.id, decodeAndCachePlan(db, request.quote_id, planJson));
    }
    await forEachBounded(chunk, RECONCILE_CONCURRENCY, request =>
      reconcileSafely(request, decoded.get(request.id) ?? null, offered)
    );
  }
  const activeRequests = activeRows.results;
  const activeLiveness = new Map<string, ActiveRequestLiveness>();
  const activeRunStatuses = new Map<string, string>();
  if (activeRequests.length > 1) {
    // Several active requests settle from one bounded liveness query and one run-status query
    // instead of two per-request reads; a prefetch fault falls back to per-request reads.
    try {
      const runIds = activeRequests.map(request =>
        paidRunIdForRequest(request.router === 'frontier' ? 'frontier' : 'efficient', request.id)
      );
      const [liveness, runStatuses] = await Promise.all([
        readActiveRequestLivenessBatch(
          db,
          activeRequests.map(request => request.id)
        ),
        readPaidRunStatuses(db, runIds),
      ]);
      for (const [id, value] of liveness) activeLiveness.set(id, value);
      for (const [id, status] of runStatuses) activeRunStatuses.set(id, status);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'benchmark_paid_active_prefetch_failed',
          requests: activeRequests.length,
          error: formatError(error).error,
        })
      );
    }
  }
  await forEachBounded(activeRequests, RECONCILE_CONCURRENCY, request => {
    const liveness = activeLiveness.get(request.id);
    const runId = paidRunIdForRequest(
      request.router === 'frontier' ? 'frontier' : 'efficient',
      request.id
    );
    return reconcileSafely(
      request,
      null,
      0,
      liveness ? { liveness, runStatus: activeRunStatuses.get(runId) ?? null } : undefined
    );
  });
  // A crash between completion and the pin callback leaves the notification on the outbox;
  // draining it here is the replay, and it is idempotent per request and confirmation.
  await drainPaidBillingOutbox(env, { limit: 25, fetchImpl: options.fetchImpl, ctx: options.ctx });
  // Deferred native usage becomes an accounting receipt as soon as the primary gateway read
  // sees it; anything still absent stays disclosed as pending.
  const receipts = await reconcilePaidUsageReceipts(env, {
    limit: 50,
    fetchImpl: options.fetchImpl,
    ctx: options.ctx,
    pollDelaysMs: [],
  });
  return { ...summary, receipts };
}

/**
 * Bytes of plan JSON one query may return. A wide pool's plan is about 250 KB and a typical one
 * about 18 KB, so this holds several wide plans or every served request in one read, while
 * bounding a single result far below D1's 50 MB result limit and the Worker's memory.
 */
const PLAN_READ_BYTE_BUDGET = 2 * 1024 * 1024;

const PLAN_ESTIMATE_CASE_ID_BYTES = {
  efficient: JSON.stringify(deciderCaseIdsForRouter('efficient', ACTIVE_MEASUREMENT_REVISION))
    .length,
  frontier: JSON.stringify(deciderCaseIdsForRouter('frontier', ACTIVE_MEASUREMENT_REVISION)).length,
} as const;

function deciderRepetitionsForRouter(router: 'efficient' | 'frontier'): number {
  const setting = POLICY_SETTINGS.deciderRepetitions;
  if (setting.kind === 'fixed' && 'fixedByRouter' in setting)
    return Number(setting.fixedByRouter[router]);
  return 1;
}

/**
 * Estimate one frozen plan's JSON byte size from the request row alone, so the plan-body read
 * can be chunked without first reading `length(plan)` over every large TEXT blob.
 *
 * The plan shape is frozen by `plan_cases = pairs × cases × repetitions`, and the router fixes
 * the case list and repetitions. The estimate bounds the JSON envelope, case ids, per-pair
 * fields, the cost array and the two base64 bitsets; a pathological quote still gets its own
 * chunk when the estimate exceeds the budget.
 */
export function estimatePlanBytes(
  request: Pick<PaidBenchmarkRequestRow, 'plan_cases' | 'router'>
): number {
  const router = request.router === 'frontier' ? 'frontier' : 'efficient';
  const repetitions = deciderRepetitionsForRouter(router);
  const caseCount = deciderCaseIdsForRouter(router, ACTIVE_MEASUREMENT_REVISION).length;
  const perPairSlots = Math.max(1, caseCount * repetitions);
  const planCases = Math.max(0, Number(request.plan_cases) || 0);
  const pairs = planCases > 0 ? Math.ceil(planCases / perPairSlots) : 0;
  const bitsetBytes = 2 * Math.ceil(Math.ceil(perPairSlots / 8) / 3) * 4;
  return 1024 + PLAN_ESTIMATE_CASE_ID_BYTES[router] + pairs * (256 + caseCount * 12 + bitsetBytes);
}

/**
 * Split the served requests into consecutive chunks whose plans fit `PLAN_READ_BYTE_BUDGET`.
 *
 * A single plan larger than the budget still gets its own chunk, so a pathological quote can
 * never make a request unreachable; it is just read alone.
 */
export function planReadChunks<T extends { quote_id: string }>(
  requests: readonly T[],
  bytes: ReadonlyMap<string, number>
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 0;
  for (const request of requests) {
    const size = bytes.get(request.quote_id) ?? 0;
    if (current.length > 0 && currentBytes + size > PLAN_READ_BYTE_BUDGET) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(request);
    currentBytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The plan JSON for one chunk of requests (one query). */
async function readPlans(
  db: D1Database,
  requests: readonly { quote_id: string }[]
): Promise<Map<string, string>> {
  const plans = new Map<string, string>();
  if (requests.length === 0) return plans;
  const rows = await db
    .prepare(
      `SELECT id, plan FROM paid_benchmark_quotes
      WHERE id IN (SELECT value FROM json_each(?))`
    )
    .bind(JSON.stringify([...new Set(requests.map(request => request.quote_id))]))
    .all<{ id: string; plan: string }>();
  for (const row of rows.results) plans.set(row.id, row.plan);
  return plans;
}

/** The own-run statuses for a batch of deterministic paid run ids (one query). */
async function readPaidRunStatuses(
  db: D1Database,
  runIds: readonly string[]
): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  if (runIds.length === 0) return statuses;
  const rows = await db
    .prepare(
      `SELECT id, status FROM benchmark_runs
      WHERE id IN (SELECT value FROM json_each(?))`
    )
    .bind(JSON.stringify([...new Set(runIds)]))
    .all<{ id: string; status: string }>();
  for (const row of rows.results) statuses.set(row.id, row.status);
  return statuses;
}

/**
 * Continue one live request: close it when it was offered budget and staged nothing for a
 * full window, otherwise stage, activate or settle it.
 *
 * `takeStageBudget` is the tick's shared, hard-capped pool. A preparing request asks for its
 * fair share and gets whatever is left, which may be zero: a tick that already spent the
 * budget leaves the rest waiting rather than raising its D1 load, and a waiting request is
 * never abandoned (its window counts only from the last slot it staged).
 */
async function reconcileOnePaidRequest(
  env: PaidBenchmarkEnv,
  request: PaidBenchmarkRequestRow,
  input: {
    now: number;
    summary: { staged: number; completed: string[]; failed: string[]; closed: string[] };
    /** The request's frozen plan, read with the rest of the served set. */
    plan: PaidBenchmarkPlan | null;
    /** Slots this tick is prepared to offer the request; 0 means it is not staging this tick. */
    offeredSlots: number;
    takeStageBudget: (wanted: number) => number;
    /** Batched active liveness snapshot, when this tick pre-read several active requests. */
    activeLiveness?: ActiveRequestLiveness;
    /** Batched own-run status paired with {@link activeLiveness}; undefined reads it. */
    activeRunStatus?: string | null;
  }
): Promise<void> {
  const db = env.BENCH_DB;
  const { now, summary } = input;
  const plan = input.plan;
  let current = request;
  if (current.status === 'active') {
    // Active requests have left the preparing stage, so any cached plan is no longer needed.
    invalidateCachedPlan(db, current.quote_id);
    // An active request must have its (deterministic, idempotent) paid run. A crash between
    // activation and run creation, or a lost run, is repaired here; a paused or failed
    // request never reaches this branch, so nothing auto-resumes a user or credit pause.
    // The same classification as the click path: a permanent plan refusal becomes a visible
    // failed request instead of an `active` row that silently does nothing forever.
    // Settle first: a request whose staged slots already finished unusable is terminal on
    // this confirmation and must never re-enter the launcher. `finish` is a no-op while
    // any slot is still live, so real work is launched exactly as before.
    const settledFirst = await finishPaidBenchmarkRequest(env, current, plan, {
      now,
      liveness: input.activeLiveness,
      runStatus: input.activeRunStatus,
    });
    if (settledFirst?.status === 'completed') {
      summary.completed.push(request.id);
      return;
    }
    if (settledFirst?.status === 'failed') {
      summary.failed.push(request.id);
      return;
    }
    // A prefetched non-null run status proves this request's exact deterministic run already
    // exists, so the launcher would only rediscover `run_exists`. Missing prefetch (`undefined`)
    // or a proven-absent run (`null`) still takes the launch-repair path.
    if (input.activeRunStatus !== undefined && input.activeRunStatus !== null) {
      summary.staged += 1;
      return;
    }
    const launch = await launchPaidRun(env, current.id);
    summary.staged += 1;
    // A launch that created a run, attached live measurement, or reconciled pairs can have
    // moved display rows. A run that already exists, a transport retry, and a permanent
    // refusal leave exactly the rows the settle above read, so re-settling them only adds
    // a duplicate scan of every staged row to every tick. The refusal itself is the one
    // terminal outcome the settle would have reported, so record it here.
    if (launch === 'failed') {
      invalidateCachedPlan(db, current.quote_id);
      summary.failed.push(request.id);
      return;
    }
    if (launch === 'already_running' || launch === 'retryable') return;
    current = (await readPaidBenchmarkRequest(env.BENCH_DB, current.id)) ?? current;
    // A resumed run may already have finished every slot (or the run may have completed
    // instantly for a fully reused plan), so settle it in the same pass.
    const settled = await finishPaidBenchmarkRequest(env, current, plan, { now });
    if (settled?.status === 'completed') summary.completed.push(request.id);
    if (settled?.status === 'failed') summary.failed.push(request.id);
    return;
  }
  if (current.status === 'preparing') {
    if (!plan) {
      // An unreadable frozen plan can never be staged or activated, and it is not a stall a
      // waiting tick can fix. Leaving it `preparing` would hold the pool's single live request
      // slot forever and block the owner from starting again, so it closes here — with a
      // retryable reason, carrying no charge — and the pass moves on to other requests.
      invalidateCachedPlan(db, request.quote_id);
      await db.batch(
        failPaidBenchmarkRequestStatements(db, {
          requestId: request.id,
          reason: 'The benchmark plan could not be read; request a new estimate.',
          retryable: true,
          now,
        })
      );
      summary.failed.push(request.id);
      console.error(
        JSON.stringify({
          event: 'benchmark_paid_plan_unreadable',
          requestId: request.id,
          quoteId: request.quote_id,
          status: request.status,
        })
      );
      return;
    }
    const lastProgress = Date.parse(current.last_staged_at ?? current.created_at);
    // A fully staged request needs no more staging: it only has to activate. It is exempt from
    // the staging-inactivity rule — its last slot is already written, so that clock stopped by
    // definition — and instead expires on its own, longer window. It also needs no slot budget,
    // so a tick that skipped it for rotation must still activate it here rather than defer it.
    if (current.staged_cases >= planSlotCount(plan)) {
      if (now - lastProgress > STAGE_ACTIVATION_GRACE_MS) {
        invalidateCachedPlan(db, current.quote_id);
        await db.batch(
          failPaidBenchmarkRequestStatements(db, {
            requestId: current.id,
            reason: 'The benchmark was ready but was not activated in time.',
            retryable: true,
            now,
          })
        );
        summary.closed.push(request.id);
        return;
      }
      current = await activateIfFullyStaged(env, current, plan, now);
    } else {
      // The abandonment check runs before budget is taken, for clarity rather than to change
      // any grant: `offered = floor(budget / staging)` is computed over exactly the rows that
      // can reach this call, so a stalled request's share is always its own and every staging
      // request receives `offered` under either order. Taking nothing for a request that is
      // being closed simply keeps the shared counter honest.
      if (now - lastProgress > STAGE_ABANDON_MS) {
        invalidateCachedPlan(db, current.quote_id);
        await db.batch(
          failPaidBenchmarkRequestStatements(db, {
            requestId: current.id,
            reason: 'Benchmark request was never activated.',
            retryable: true,
            now,
          })
        );
        summary.closed.push(current.id);
        return;
      }
      const granted = input.takeStageBudget(input.offeredSlots);
      // Nothing left: the request waits for the next tick. It is not failed for inactivity,
      // because waiting is not a stall and its own window only advances on real staging.
      if (granted === 0) return;
      const staged = await stagePaidBenchmarkRequest(env, current, plan, {
        budgetSlots: granted,
        now,
      });
      if (staged.status === 'aborted') {
        invalidateCachedPlan(db, current.quote_id);
        await db.batch(
          failPaidBenchmarkRequestStatements(db, {
            requestId: current.id,
            reason: staged.reason,
            retryable: true,
            now,
          })
        );
        summary.failed.push(request.id);
        return;
      }
      // Activation runs in the same pass that wrote the last slot: a request that just became
      // fully staged is activated now, so no window exists between the two states.
      current = await activateIfFullyStaged(env, current, plan, now, staged.staged);
    }
  }
  summary.staged += 1;
  const finished = await finishPaidBenchmarkRequest(env, current, plan, { now });
  if (finished?.status === 'completed') summary.completed.push(request.id);
  if (finished?.status === 'failed') summary.failed.push(request.id);
}

/**
 * The paid benchmark endpoint. The web authorizes the saved pool and forwards its immutable
 * context; the worker authorizes every follow-up against the stored request's owner and
 * router, so a progress or pause call can only reach its own pool's request.
 */
export function registerPaidBenchmarkRoutes(app: Hono<HonoEnv>): void {
  const routes = GOVERNED_ROUTE_TABLE;
  app.on(routes.paidBenchmarkPost.method, routes.paidBenchmarkPost.path, async c => {
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = PaidBenchmarkWorkerRequestSchema.safeParse(body);
    if (!parsed.success)
      return c.json(
        {
          error: {
            code: 'invalid_request',
            message: 'Invalid paid benchmark request',
            issues: parsed.error.issues,
          },
        },
        400
      );
    const request = parsed.data;
    const env = c.env;
    const now = Date.now();
    switch (request.action) {
      case 'quote': {
        const engineIdentity = computeEngineIdentity('decider', request.context.baseRouter);
        const outcome = await buildPaidBenchmarkPlan(
          { db: env.BENCH_DB, env },
          {
            context: request.context,
            engineIdentity,
            // Derived by the web from the authorized saved-pool row, never client input.
            projectId: benchmarkProjectId({
              scope: request.ownerType,
              slug: request.poolSlug,
              routerId: request.routerId,
            }),
          }
        );
        if (outcome.status === 'empty')
          return c.json({ status: 'empty' } satisfies PaidBenchmarkQuote);
        if (outcome.status === 'blocked')
          return c.json(
            {
              error: {
                code: outcome.retryable ? 'retryable' : 'blocked',
                message: outcome.reason,
              },
            },
            outcome.retryable ? 503 : 422
          );
        const id = crypto.randomUUID();
        const expiresAt = new Date(now + PAID_QUOTE_TTL_MS).toISOString();
        await createPaidBenchmarkQuote(env.BENCH_DB, {
          id,
          owner: ownerOf(request.ownerType, request.ownerId),
          organizationId: request.ownerType === 'org' ? request.ownerId : null,
          router: request.context.baseRouter,
          routerId: request.routerId,
          poolVersion: request.poolVersion,
          engineIdentity,
          context: stableStringify(request.context),
          plan: JSON.stringify(outcome.plan),
          estimateMicrodollars: outcome.plan.estimateMicrodollars,
          maximumMicrodollars: outcome.plan.maximumMicrodollars,
          planCases: planSlotCount(outcome.plan),
          expiresAt,
          now,
        });
        return c.json({
          status: 'ready',
          id,
          expiresAt,
          estimateMicrodollars: outcome.plan.estimateMicrodollars,
          maximumMicrodollars: outcome.plan.maximumMicrodollars,
          cases: outcome.plan.counts,
          aliases: outcome.plan.aliases,
        } satisfies PaidBenchmarkQuote);
      }
      case 'start':
        return c.json(
          await startPaidBenchmark(env, {
            quoteId: request.quoteId,
            actorUserId: request.actorUserId,
            ownerType: request.ownerType,
            ownerId: request.ownerId,
            routerId: request.routerId,
            poolSlug: request.poolSlug,
            poolVersion: request.poolVersion,
            context: request.context,
          })
        );
      case 'progress': {
        const owner = ownerOf(request.ownerType, request.ownerId);
        const stored = request.requestId
          ? await readPaidBenchmarkRequest(env.BENCH_DB, request.requestId)
          : await readLatestRequest(env.BENCH_DB, owner, request.routerId);
        if (!stored || !requestOwnedBy(stored, owner, request.routerId))
          return c.json({ status: 'empty' } satisfies PaidBenchmarkProgress);
        // Only a preparing request advances its frozen plan; active/terminal polls settle
        // from stored plan_cases and status probes, so they never read or parse quote JSON.
        let plan: PaidBenchmarkPlan | null = null;
        if (stored.status === 'preparing') {
          // Authorization and current state above always came from D1. The plan is immutable
          // for the life of the quote and confirmed by this preparing row, so a cached decode
          // can skip the quote blob read and Zod validation on repeated polls.
          plan = getCachedPlan(env.BENCH_DB, stored.quote_id);
          if (!plan) {
            const quote = await readPaidBenchmarkQuote(env.BENCH_DB, stored.quote_id);
            plan = quote ? decodeAndCachePlan(env.BENCH_DB, stored.quote_id, quote.plan) : null;
          }
          if (!plan) return c.json({ status: 'empty' } satisfies PaidBenchmarkProgress);
        } else {
          invalidateCachedPlan(env.BENCH_DB, stored.quote_id);
        }
        const progress = await progressFor(env, stored, plan, {
          cursor: request.cursor,
          budgetSlots: STAGE_BUDGET_SLOTS,
        });
        if (stored.status === 'preparing' && progress.status !== 'preparing')
          invalidateCachedPlan(env.BENCH_DB, stored.quote_id);
        return c.json(progress);
      }
      case 'pause':
        return c.json(
          await pausePaidBenchmark(env, {
            ownerType: request.ownerType,
            ownerId: request.ownerId,
            routerId: request.routerId,
            requestId: request.requestId,
            now,
          })
        );
    }
  });
}
