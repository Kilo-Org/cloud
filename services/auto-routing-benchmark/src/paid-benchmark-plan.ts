/**
 * Planning and pricing for user-paid custom-pool benchmarks.
 *
 * A quote is computed from the exact case-run identity the benchmark already uses:
 * (engine identity, concrete model, variant, repetition, case). The plan is immutable
 * for the life of its quote and carries only what admission and progress need:
 *
 * - `caseIds` is the router's case list at the measured revision, in dataset order, so a
 *   deploy that changes the dataset cannot change what an already-confirmed quote measures.
 * - Per concrete pair, one bit per (case index, repetition) says which slots the quote
 *   needs measured and which of those Kilo already covers with a sticky platform case run.
 *   A bitset is ~30 bytes per pair instead of thousands of slot rows, which keeps the
 *   quote row far below D1's row limit even for a maximal pool.
 * - Per concrete pair, the microdollar cost of one repetition of each case. Costs are
 *   integers so the reservation split has no rounding leak.
 *
 * Reuse is decided in two layers, both read-only. A pair whose profile is already `ready`
 * at this engine identity and repetition count is serving today, so every slot is reused and
 * nothing is quoted: a deploy that adds measured cases (revision-3 probes, the pwd-base case)
 * must not create new demand for a model that already serves. For a pair that is not ready,
 * the canonical predicate (`PRIOR_CASE_RESULTS_REUSE_SQL` and `minimumCaseRevisions`) fills
 * each (case, repetition) slot from a valid, non-invalidated stored draw. Repetition r is
 * filled only by repetition r, so one stored draw is never counted twice.
 */
import {
  AutoRouterSchema,
  customRouterEntryKey,
  resolveEffectivePolicy,
  type AutoRouter,
  type BenchmarkConfig,
  type BenchmarkPair,
  type CandidatePricing,
  type CustomRouterBenchmarkContext,
  type PaidBenchmarkQuoteCounts,
  PaidBenchmarkQuoteAliasSchema,
  PaidBenchmarkQuoteCountsSchema,
} from '@kilocode/auto-routing-contracts';
import * as z from 'zod';
import { getBenchmarkConfig } from './config';
import caseComplexity from './datasets/case-complexity.json';
import { exactPairKey, listReadyCurrentProfilesForEntries } from './db';
import { hasMeasuringRun } from './profile-readiness';
import { permanentProfileFailureMatchSql } from './profile-failure';
import { activePlatformRequestedProfileSql, type PaidCaseRunRowStatus } from './db-schema';
import {
  deciderRunScopeSql,
  minimumPromptRevisionFloorSql,
  minimumPromptRevisionsCteSql,
  pendingOutputUngradedSql,
  profileInvalidationFenceSql,
  reusablePendingOutputPayloadSql,
  usableGradedResultSql,
} from './case-reuse-predicates';
import type { PaidCaseKey, PaidCreditOwner } from './paid-case-store';
import {
  ACTIVE_MEASUREMENT_REVISION,
  deciderCasesForRouter,
  minimumCaseRevisions,
  type MeasuredCase,
} from './measurement-revision';
import { isProbeCase } from './datasets/probe-cases';
import {
  type BenchmarkModelCatalogSchema,
  MIN_BENCHMARK_INPUT_TOKENS,
  benchmarkPairUnavailability,
  catalogCandidatePrices,
  createBenchmarkModelCatalogIndex,
  fetchBenchmarkModelCatalog,
} from './platform-models';
import { variantFromStorage, variantToStorage } from './reasoning-effort';

const CASE_COMPLEXITY_BUCKETS = caseComplexity as Record<string, string>;

/**
 * Token assumptions for a case with no measured cost at this engine identity. The input
 * floor is the CLI harness prompt plus a short case (the same constant the drain uses to
 * reject too-small context windows); output is a short graded answer, or a larger budget
 * for a case that must drive tool calls. These are documented estimates, not measurements.
 */
export const ASSUMED_OUTPUT_TOKENS = 512;
export const ASSUMED_TOOL_OUTPUT_TOKENS = 2_048;
const CHARS_PER_TOKEN = 4;

export type PaidPlanCaseClass = keyof PaidBenchmarkQuoteCounts;

export type PaidPlanPair = {
  model: string;
  /** Storage variant key (`''` is the default variant), so the plan never re-canonicalises. */
  variant: string;
  /**
   * True when this pair was already ready (serving) at the quoted engine identity and
   * repetition count. Recorded at quote time so staging never re-derives it: a serving pair
   * is never staged, never priced, and its v3 probe draws are never re-checked.
   */
  serving: boolean;
  /** Missing slots, bit index = caseIndex * repetitions + rep. */
  missing: string;
  /** Of those missing slots, the ones a sticky platform case run already covers. */
  covered: string;
  /** Microdollars for one repetition of each case, indexed by case index. */
  cost: number[];
};

export type PaidBenchmarkPlan = {
  version: 1;
  router: AutoRouter;
  engineIdentity: string;
  revision: number;
  repetitions: number;
  caseIds: string[];
  /** Sorted by (model, variant); slot order is pair index, case index, repetition. */
  pairs: PaidPlanPair[];
  counts: Record<PaidPlanCaseClass, number>;
  estimateMicrodollars: number;
  maximumMicrodollars: number;
  aliases: { model: string; target: string }[];
  /**
   * The reserved benchmark project every model call of this request is attributed to,
   * derived from the authenticated saved pool (`benchmarkProjectId`), never from client
   * input. Frozen with the quote, so a later pool rename cannot split one request's usage.
   */
  projectId: string;
};

const BitsetSchema = z.string().min(1).max(4096);
const PlanPairSchema = z.object({
  model: z.string().min(1),
  variant: z.string(),
  serving: z.boolean(),
  missing: BitsetSchema,
  covered: BitsetSchema,
  cost: z.array(z.int().nonnegative()),
});
export const PaidBenchmarkPlanSchema = z.object({
  version: z.literal(1),
  router: AutoRouterSchema,
  engineIdentity: z.string().min(1),
  revision: z.int().positive(),
  repetitions: z.int().positive(),
  caseIds: z.array(z.string().min(1)),
  pairs: z.array(PlanPairSchema),
  counts: PaidBenchmarkQuoteCountsSchema,
  estimateMicrodollars: z.int().nonnegative(),
  maximumMicrodollars: z.int().nonnegative(),
  aliases: z.array(
    PaidBenchmarkQuoteAliasSchema.extend({
      model: z.string().min(1),
      target: z.string().min(1),
    })
  ),
  projectId: z.string().min(1).max(256),
});

export type PaidPlanOutcome =
  | { status: 'empty' }
  | { status: 'blocked'; reason: string; retryable: boolean }
  | { status: 'ready'; plan: PaidBenchmarkPlan };

// --- bitsets -------------------------------------------------------------------------

function bitsetBytes(bitCount: number): Uint8Array {
  return new Uint8Array(Math.max(1, Math.ceil(bitCount / 8)));
}

function encodeBitset(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBitset(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function setBit(bytes: Uint8Array, bit: number): void {
  bytes[bit >> 3] |= 1 << (bit & 7);
}

function readBit(bytes: Uint8Array, bit: number): boolean {
  return (bytes[bit >> 3] & (1 << (bit & 7))) !== 0;
}

export type DecodedPlanPairBits = { missing: Uint8Array; covered: Uint8Array };

/** Decode one pair's base64 missing/covered bitsets once for repeated slot checks. */
export function decodePlanPairBits(
  pair: Pick<PaidPlanPair, 'missing' | 'covered'>
): DecodedPlanPairBits {
  return { missing: decodeBitset(pair.missing), covered: decodeBitset(pair.covered) };
}

/** Whether a decoded pair bitset has the bit for one slot. */
export function planBitsetHasSlot(
  bytes: Uint8Array,
  caseIndex: number,
  repetitions: number,
  rep: number
): boolean {
  return readBit(bytes, planSlotBit(caseIndex, repetitions, rep));
}

export function planSlotBit(caseIndex: number, repetitions: number, rep: number): number {
  return caseIndex * repetitions + rep;
}

export function planSlotCount(
  plan: Pick<PaidBenchmarkPlan, 'pairs' | 'caseIds' | 'repetitions'>
): number {
  return plan.pairs.length * plan.caseIds.length * plan.repetitions;
}

/** The exact slot at a flat index; `null` past the end of the plan. */
export function planSlotAt(
  plan: Pick<PaidBenchmarkPlan, 'pairs' | 'caseIds' | 'repetitions'>,
  index: number
): { pairIndex: number; caseIndex: number; rep: number } | null {
  if (!Number.isSafeInteger(index) || index < 0) return null;
  const perPair = plan.caseIds.length * plan.repetitions;
  if (perPair <= 0) return null;
  const pairIndex = Math.floor(index / perPair);
  if (pairIndex >= plan.pairs.length) return null;
  const within = index - pairIndex * perPair;
  return {
    pairIndex,
    caseIndex: Math.floor(within / plan.repetitions),
    rep: within % plan.repetitions,
  };
}

export function planSlotIsMissing(
  plan: Pick<PaidBenchmarkPlan, 'pairs' | 'repetitions'>,
  pairIndex: number,
  caseIndex: number,
  rep: number
): boolean {
  const pair = plan.pairs[pairIndex];
  if (!pair) return false;
  return readBit(decodeBitset(pair.missing), planSlotBit(caseIndex, plan.repetitions, rep));
}

export function planSlotIsCovered(
  plan: Pick<PaidBenchmarkPlan, 'pairs' | 'repetitions'>,
  pairIndex: number,
  caseIndex: number,
  rep: number
): boolean {
  const pair = plan.pairs[pairIndex];
  if (!pair) return false;
  return readBit(decodeBitset(pair.covered), planSlotBit(caseIndex, plan.repetitions, rep));
}

export function planSlotKey(
  plan: PaidBenchmarkPlan,
  slot: { pairIndex: number; caseIndex: number; rep: number }
): PaidCaseKey {
  const pair = plan.pairs[slot.pairIndex];
  const caseId = plan.caseIds[slot.caseIndex];
  if (!pair || !caseId) throw new Error('paid benchmark plan slot is out of range');
  return {
    engineIdentity: plan.engineIdentity,
    model: pair.model,
    variant: pair.variant,
    rep: slot.rep,
    caseId,
  };
}

// --- measured costs ------------------------------------------------------------------

function isMeasuredCost(costUsd: number): boolean {
  return Number.isFinite(costUsd) && costUsd >= 0;
}

/** Microdollars for a USD cost, rounded up so a cheap case never prices as free. */
export function usdToMicrodollars(costUsd: number): number {
  if (!isMeasuredCost(costUsd)) throw new RangeError('A benchmark cost must be finite and >= 0');
  return Math.max(1, Math.ceil(costUsd * 1_000_000));
}

/** A slot's share when `otherPayers` accounts already pay the same case run. */
export function sharedShareMicrodollars(cost: number, otherPayers: number): number {
  return Math.ceil(cost / (Math.max(0, otherPayers) + 1));
}

const TRANSCRIPT_LENGTH_MEMO_MAX_ENTRIES = 1024;
const TRANSCRIPT_LENGTH_MEMO_TTL_MS = 60_000;

export type TranscriptLengthMemo = {
  get(transcript: object): number | undefined;
  set(transcript: object, length: number): void;
  clear(): void;
};

/** Per-pricing-pass memo of probe transcript JSON lengths, keyed by transcript reference. */
export function createTranscriptLengthMemo(now: () => number = Date.now): TranscriptLengthMemo {
  const entries = new Map<object, { length: number; expiresAt: number }>();
  return {
    get(transcript) {
      const entry = entries.get(transcript);
      if (!entry) return undefined;
      if (now() >= entry.expiresAt) {
        entries.delete(transcript);
        return undefined;
      }
      return entry.length;
    },
    set(transcript, length) {
      if (entries.has(transcript)) entries.delete(transcript);
      else if (entries.size >= TRANSCRIPT_LENGTH_MEMO_MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(transcript, { length, expiresAt: now() + TRANSCRIPT_LENGTH_MEMO_TTL_MS });
    },
    clear() {
      entries.clear();
    },
  };
}

function probeTranscriptLength(transcript: object, memo?: TranscriptLengthMemo): number {
  const cached = memo?.get(transcript);
  if (cached !== undefined) return cached;
  const length = JSON.stringify(transcript).length;
  memo?.set(transcript, length);
  return length;
}

export function fallbackCaseCostMicrodollars(
  benchCase: MeasuredCase,
  pricing: CandidatePricing,
  transcriptLengthMemo?: TranscriptLengthMemo
): number {
  const declared = isProbeCase(benchCase) ? benchCase.probe.transcript : null;
  const longContext = 'longContext' in benchCase ? benchCase.longContext : undefined;
  const promptChars =
    declared !== null
      ? probeTranscriptLength(declared, transcriptLengthMemo)
      : 'systemPrompt' in benchCase
        ? benchCase.systemPrompt.length + benchCase.userPrompt.length
        : 0;
  const caseTokens = Math.ceil(promptChars / CHARS_PER_TOKEN);
  const inputTokens =
    longContext !== undefined
      ? Math.max(MIN_BENCHMARK_INPUT_TOKENS, caseTokens, longContext.targetTokens)
      : Math.max(MIN_BENCHMARK_INPUT_TOKENS, caseTokens);
  const outputTokens =
    'requiredToolCalls' in benchCase && benchCase.requiredToolCalls
      ? ASSUMED_TOOL_OUTPUT_TOKENS
      : ASSUMED_OUTPUT_TOKENS;
  const costUsd =
    inputTokens * pricing.promptUsdPerToken + outputTokens * pricing.completionUsdPerToken;
  return usdToMicrodollars(costUsd);
}

export type PairCostHistory = {
  /** Case id → mean microdollars of its measured draws at this engine identity. */
  byCase: Map<string, number>;
  /** Complexity bucket → mean microdollars of that pair's measured cases in it. */
  byBucket: Map<string, number>;
  /** Mean microdollars over every measured case of the pair. */
  mean: number | null;
};

export function summariseCostHistory(
  rows: readonly { case_id: string; cost_usd: number | null }[]
): PairCostHistory {
  const sums = new Map<string, { total: number; count: number }>();
  for (const row of rows) {
    // An impossible stored cost is no measurement; the case prices from its other evidence.
    if (row.cost_usd === null || !isMeasuredCost(row.cost_usd)) continue;
    const entry = sums.get(row.case_id) ?? { total: 0, count: 0 };
    entry.total += row.cost_usd;
    entry.count += 1;
    sums.set(row.case_id, entry);
  }
  const byCase = new Map<string, number>();
  for (const [caseId, entry] of sums)
    byCase.set(caseId, usdToMicrodollars(entry.total / entry.count));

  const buckets = new Map<string, { total: number; count: number }>();
  let total = 0;
  for (const [caseId, microdollars] of byCase) {
    const bucket = CASE_COMPLEXITY_BUCKETS[caseId] ?? 'medium';
    const entry = buckets.get(bucket) ?? { total: 0, count: 0 };
    entry.total += microdollars;
    entry.count += 1;
    buckets.set(bucket, entry);
    total += microdollars;
  }
  return {
    byCase,
    byBucket: new Map(
      [...buckets].map(([bucket, entry]) => [bucket, Math.ceil(entry.total / entry.count)])
    ),
    mean: byCase.size > 0 ? Math.ceil(total / byCase.size) : null,
  };
}

/**
 * Cost used for an unmeasured case: the pair's own measurement of that case, then the
 * pair's measured mean for the same input-size bucket, then the pair's measured mean, and
 * only then the catalog price with the documented token assumptions. A long-context case
 * never borrows a bucket mean: short cases would understate a 100k-token request by more
 * than an order of magnitude, so it is either measured exactly or priced from the catalog
 * for its own context. Null when the catalog cannot price the model, which fails the quote
 * closed instead of inventing a limit.
 */
export function caseCostMicrodollars(
  input: {
    pair: BenchmarkPair;
    benchCase: MeasuredCase;
    history: PairCostHistory;
    pricing: CandidatePricing | null;
    longContext: boolean;
  },
  transcriptLengthMemo?: TranscriptLengthMemo
): number | null {
  const exact = input.history.byCase.get(input.benchCase.id);
  if (exact !== undefined) return exact;
  if (input.longContext)
    return input.pricing === null
      ? null
      : fallbackCaseCostMicrodollars(input.benchCase, input.pricing, transcriptLengthMemo);
  const bucket = CASE_COMPLEXITY_BUCKETS[input.benchCase.id] ?? 'medium';
  const bucketMean = input.history.byBucket.get(bucket);
  if (bucketMean !== undefined) return bucketMean;
  if (input.history.mean !== null) return input.history.mean;
  if (input.pricing === null) return null;
  return fallbackCaseCostMicrodollars(input.benchCase, input.pricing, transcriptLengthMemo);
}

// --- reuse and admission reads -------------------------------------------------------

type PaidSlotFilters = { caseIds?: boolean; reps?: boolean };

/**
 * Shared slot eligibility predicate for one concrete pair. The minimum-revision map is bound
 * first by the statement-scope {@link minimumPromptRevisionsCteSql}; the predicate itself binds
 * router, engine identity, repetitions, model, variant, then the optional case and repetition
 * lists. Both reuse and pending-output reads use this exact predicate so their guards cannot
 * drift.
 */
function paidSlotEligibilityWithPairSql(pairClause: string, filters: PaidSlotFilters = {}): string {
  const caseFilter = filters.caseIds
    ? ` AND source.case_id IN (SELECT value FROM json_each(?))`
    : '';
  const repFilter = filters.reps ? ` AND source.rep IN (SELECT value FROM json_each(?))` : '';
  return `
      AND ${deciderRunScopeSql({ routerSql: '?', engineIdentitySql: '?' })}
      AND source.rep < ?
      AND ${pairClause}${caseFilter}${repFilter}
      AND ${profileInvalidationFenceSql({
        routerSql: 'run.router',
        engineIdentitySql: 'run.engine_identity',
        sourceModelSql: 'source.model',
        sourceVariantSql: 'source.variant',
      })}
      AND ${minimumPromptRevisionFloorSql({
        sourceCaseIdSql: 'source.case_id',
        sourcePromptRevisionSql: 'source.prompt_revision',
      })}`;
}

export function paidSlotEligibilitySql(filters: PaidSlotFilters = {}): string {
  return paidSlotEligibilityWithPairSql('source.model = ? AND source.variant = ?', filters);
}

function paidBatchedMinimumRevisionsCte(): string {
  return `minimum_revisions AS MATERIALIZED (
    SELECT key AS case_id, value AS minimum_revision FROM json_each(?)
  )`;
}

/**
 * Pair/run compatibility for batched evidence, evaluated before joining source slots. The
 * profile invalidation fence depends only on the requested pair and run, so evaluating it
 * here avoids repeating it for every slot of the run.
 */
function paidBatchedCompatibleRunsCte(): string {
  return `compatible_runs AS MATERIALIZED (
    SELECT wanted.value ->> 0 AS model, wanted.value ->> 1 AS variant,
      run.id AS run_id, run.started_at AS started_at
    FROM json_each(?) AS wanted
    CROSS JOIN benchmark_runs AS run INDEXED BY IX_benchmark_runs_decider_settled_engine_started
    WHERE 1
      AND ${deciderRunScopeSql({ routerSql: '?', engineIdentitySql: '?' })}
      AND ${profileInvalidationFenceSql({
        routerSql: 'run.router',
        engineIdentitySql: 'run.engine_identity',
        sourceModelSql: 'wanted.value ->> 0',
        sourceVariantSql: 'wanted.value ->> 1',
      })}
  )`;
}

function paidBatchedSlotConditionsSql(filters: PaidSlotFilters = {}): string {
  const caseFilter = filters.caseIds
    ? ` AND source.case_id IN (SELECT value FROM json_each(?))`
    : '';
  const repFilter = filters.reps ? ` AND source.rep IN (SELECT value FROM json_each(?))` : '';
  return ` AND source.rep < ?${caseFilter}${repFilter}`;
}

const BATCHED_MINIMUM_REVISION_CONDITION =
  'COALESCE(source.prompt_revision < minimum.minimum_revision, 0) = 0';

/**
 * Valid stored draws for one concrete pair at this engine identity, restricted to the
 * repetitions the plan measures, the case minimum revisions and the profile invalidation
 * rule — the same predicate the run's own prior-case copy uses. Optional case/repetition
 * filters keep a staging slice from rescanning the whole pair.
 *
 * The filters travel as two JSON arrays instead of one bound value per case and repetition: a
 * slice of a wide pool names hundreds of cases, and D1 rejects any statement with more than 100
 * bound parameters. One binding per list keeps the statement's total flat: eight values with
 * both filters (the minimum-revision map, router, engine identity, repetitions, model, variant,
 * the case list and the repetition list), six with no filter, seven with exactly one.
 */
export function paidReuseDrawsSql(filters: PaidSlotFilters = {}): string {
  return `
  WITH ${minimumPromptRevisionsCteSql()},
  ranked AS (
    SELECT source.case_id, source.rep, source.cost_usd,
      ROW_NUMBER() OVER (
        PARTITION BY source.case_id, source.rep
        ORDER BY run.started_at DESC, run.id DESC
      ) AS reuse_rank
    -- Seek compatible slots by the slot index, then probe the run by primary key.
    FROM case_results AS source
    CROSS JOIN benchmark_runs AS run
    WHERE run.id = source.run_id${paidSlotEligibilitySql(filters)}
      AND ${usableGradedResultSql('source')}
  )
  SELECT case_id, rep, cost_usd FROM ranked WHERE reuse_rank = 1`;
}

/**
 * Recoverable pending outputs for one pair — the twin of {@link paidReuseDrawsSql}.
 *
 * The runner's startup adoption copies a prior run's durable ungraded output
 * (`PRIOR_PENDING_OUTPUTS_REUSE_SQL`) and grades it in place, so a case whose only live
 * evidence is such an output is *not* a new paid measurement. Quoting it as paid would be a
 * false charge; this query mirrors that eligibility exactly (same run/engine/invalidation and
 * minimum-revision guards, valid exit code, no output already graded for that slot).
 */
export function paidPendingOutputsSql(filters: PaidSlotFilters = {}): string {
  return `
  WITH ${minimumPromptRevisionsCteSql()}
  SELECT DISTINCT source.case_id, source.rep
  FROM pending_decider_outputs AS source
  CROSS JOIN benchmark_runs AS run
  WHERE run.id = source.run_id${paidSlotEligibilitySql(filters)}
    AND ${reusablePendingOutputPayloadSql('source')}
    AND ${pendingOutputUngradedSql('source')}`;
}

/**
 * Pairs the live platform queue already owns at this engine identity and repetition count.
 *
 * The registry row is the durable membership record: `platform_requested = 1` is written when
 * the platform subscription is admitted and stays set while the platform's own run may not yet
 * have materialized a case run. A pair the platform owns is paid by Kilo, so quoting it as user
 * cost would be a prospective charge for work the platform is about to do — and the runtime
 * contradicts it by latching coverage on the first platform claim.
 *
 * Indexed by the registry PK prefix (router, model, variant, engine, repetitions).
 */
export async function readPlatformRequestedPairs(
  db: D1Database,
  input: {
    router: AutoRouter;
    engineIdentity: string;
    repetitions: number;
    pairs: readonly BenchmarkPair[];
  }
): Promise<Set<string>> {
  if (input.pairs.length === 0) return new Set();
  const pairs = input.pairs.map(pair => [pair.model, variantToStorage(pair.variant)]);
  const rows = await db
    .prepare(
      `SELECT profile.model, profile.variant FROM json_each(?) AS wanted
      JOIN benchmark_profiles AS profile
        ON profile.router = ?
        AND profile.model = wanted.value ->> 0
        AND profile.variant = wanted.value ->> 1
        AND profile.engine_identity = ?
        AND profile.repetitions = ?
      WHERE ${activePlatformRequestedProfileSql('profile')}`
    )
    .bind(JSON.stringify(pairs), input.router, input.engineIdentity, input.repetitions)
    .all<{ model: string; variant: string }>();
  const found = new Set<string>();
  for (const row of rows.results) {
    found.add(exactPairKey(row.model, variantFromStorage(row.variant)));
  }
  return found;
}

export type StoredDraw = { case_id: string; rep: number; cost_usd: number | null };

export type OpenCaseRun = {
  case_id: string;
  rep: number;
  status: PaidCaseRunRowStatus;
  platform_covered: number;
  result_usable: number;
  /** Distinct owner units already paying this case run. */
  payers: number;
};

/** Deduplicated storage-form `[model, variant]` tuples for a set-based pair query. */
function pairTuples(pairs: readonly BenchmarkPair[]): Array<[string, string]> {
  const seen = new Set<string>();
  const tuples: Array<[string, string]> = [];
  for (const pair of pairs) {
    const variant = variantToStorage(pair.variant);
    const key = `${pair.model}\u0000${variant}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tuples.push([pair.model, variant]);
  }
  return tuples;
}

type PaidPairsSlotInput = {
  router: AutoRouter;
  engineIdentity: string;
  repetitions: number;
  pairs: readonly BenchmarkPair[];
  minimumRevisions: Record<string, number>;
  /** Optional JSON-array filter applied across every requested pair (flat D1 bindings). */
  caseIds?: readonly string[];
  reps?: readonly number[];
};

function paidPairsSlotFilters(input: PaidPairsSlotInput): PaidSlotFilters {
  return {
    caseIds: (input.caseIds?.length ?? 0) > 0,
    reps: (input.reps?.length ?? 0) > 0,
  };
}

function paidPairsSlotFilterBindings(input: PaidPairsSlotInput): unknown[] {
  const caseIds = input.caseIds ?? [];
  const reps = input.reps ?? [];
  return [
    ...(caseIds.length > 0 ? [JSON.stringify(caseIds)] : []),
    ...(reps.length > 0 ? [JSON.stringify(reps)] : []),
  ];
}

/**
 * Valid stored draws for every requested pair in one set-based query. Each pair's ranking is
 * partitioned by `(model, variant, case_id, rep)` so draws from one pair or variant never
 * shadow another's; the same slot-eligibility predicate as {@link paidReuseDrawsSql}.
 */
export async function readPairsStoredDraws(
  db: D1Database,
  input: PaidPairsSlotInput
): Promise<Map<string, StoredDraw[]>> {
  const byPair = new Map<string, StoredDraw[]>();
  const tuples = pairTuples(input.pairs);
  if (tuples.length === 0) return byPair;
  for (const [model, variant] of tuples)
    byPair.set(exactPairKey(model, variantFromStorage(variant)), []);
  const rows = await db
    .prepare(
      `WITH ${paidBatchedMinimumRevisionsCte()},
      ${paidBatchedCompatibleRunsCte()},
      ranked AS (
        SELECT source.model, source.variant, source.case_id, source.rep, source.cost_usd,
          ROW_NUMBER() OVER (
            PARTITION BY source.model, source.variant, source.case_id, source.rep
            ORDER BY compatible.started_at DESC, compatible.run_id DESC
          ) AS reuse_rank
        FROM compatible_runs AS compatible
        CROSS JOIN case_results AS source INDEXED BY sqlite_autoindex_case_results_1
          ON source.run_id = compatible.run_id
          AND source.model = compatible.model
          AND source.variant = compatible.variant
        LEFT JOIN minimum_revisions AS minimum ON minimum.case_id = source.case_id
        WHERE 1${paidBatchedSlotConditionsSql(paidPairsSlotFilters(input))}
          AND ${BATCHED_MINIMUM_REVISION_CONDITION}
          AND ${usableGradedResultSql('source')}
      )
      SELECT model, variant, case_id, rep, cost_usd FROM ranked WHERE reuse_rank = 1`
    )
    .bind(
      JSON.stringify(input.minimumRevisions),
      JSON.stringify(tuples),
      input.router,
      input.engineIdentity,
      input.repetitions,
      ...paidPairsSlotFilterBindings(input)
    )
    .all<StoredDraw & { model: string; variant: string }>();
  for (const row of rows.results) {
    const key = exactPairKey(row.model, variantFromStorage(row.variant));
    byPair.get(key)?.push({ case_id: row.case_id, rep: row.rep, cost_usd: row.cost_usd });
  }
  return byPair;
}

/** Slots whose only live evidence is a recoverable pending output, for every requested pair. */
export async function readPairsPendingOutputs(
  db: D1Database,
  input: PaidPairsSlotInput
): Promise<Map<string, Array<{ case_id: string; rep: number }>>> {
  const byPair = new Map<string, Array<{ case_id: string; rep: number }>>();
  const tuples = pairTuples(input.pairs);
  if (tuples.length === 0) return byPair;
  for (const [model, variant] of tuples)
    byPair.set(exactPairKey(model, variantFromStorage(variant)), []);
  const rows = await db
    .prepare(
      `WITH ${paidBatchedMinimumRevisionsCte()},
      ${paidBatchedCompatibleRunsCte()}
      SELECT DISTINCT source.model, source.variant, source.case_id, source.rep
      FROM compatible_runs AS compatible
      CROSS JOIN pending_decider_outputs AS source INDEXED BY sqlite_autoindex_pending_decider_outputs_1
        ON source.run_id = compatible.run_id
        AND source.model = compatible.model
        AND source.variant = compatible.variant
      LEFT JOIN minimum_revisions AS minimum ON minimum.case_id = source.case_id
      WHERE 1${paidBatchedSlotConditionsSql(paidPairsSlotFilters(input))}
        AND ${BATCHED_MINIMUM_REVISION_CONDITION}
        AND ${reusablePendingOutputPayloadSql('source')}
        AND ${pendingOutputUngradedSql('source')}`
    )
    .bind(
      JSON.stringify(input.minimumRevisions),
      JSON.stringify(tuples),
      input.router,
      input.engineIdentity,
      input.repetitions,
      ...paidPairsSlotFilterBindings(input)
    )
    .all<{ model: string; variant: string; case_id: string; rep: number }>();
  for (const row of rows.results) {
    const key = exactPairKey(row.model, variantFromStorage(row.variant));
    byPair.get(key)?.push({ case_id: row.case_id, rep: row.rep });
  }
  return byPair;
}

/** Distinct active payer count for the case run's current generation. */
function openCaseRunPayersSql(includePayers?: boolean): string {
  return includePayers === false
    ? `0 AS payers`
    : `(SELECT COUNT(DISTINCT payer.owner_type || ':' || payer.owner_id)
          FROM benchmark_case_payers AS payer
          WHERE payer.engine_identity = run.engine_identity AND payer.model = run.model
            AND payer.variant = run.variant AND payer.rep = run.rep
            AND payer.case_id = run.case_id AND payer.generation = run.generation
            AND payer.status IN ('eligible', 'accepted')) AS payers`;
}

/**
 * Live open case runs for every requested pair in one set-based query, with distinct
 * eligible/accepted payer counts for each run's current generation. Terminal rows are
 * excluded so historical case runs do not run correlated payer subqueries.
 */
export async function readPairsOpenCaseRuns(
  db: D1Database,
  input: {
    engineIdentity: string;
    pairs: readonly BenchmarkPair[];
    /** When set, restrict open runs to the plan's measured repetitions (`rep < repetitions`). */
    repetitions?: number;
    /** Optional JSON-array filters applied across every requested pair (flat D1 bindings). */
    caseIds?: readonly string[];
    reps?: readonly number[];
    includePayers?: boolean;
  }
): Promise<Map<string, OpenCaseRun[]>> {
  const byPair = new Map<string, OpenCaseRun[]>();
  const tuples = pairTuples(input.pairs);
  if (tuples.length === 0) return byPair;
  for (const [model, variant] of tuples)
    byPair.set(exactPairKey(model, variantFromStorage(variant)), []);
  const repFilter = input.repetitions === undefined ? '' : ' AND run.rep < ?';
  const caseIds = input.caseIds ?? [];
  const reps = input.reps ?? [];
  const caseFilter =
    caseIds.length > 0 ? ` AND run.case_id IN (SELECT value FROM json_each(?))` : '';
  const slotRepFilter = reps.length > 0 ? ` AND run.rep IN (SELECT value FROM json_each(?))` : '';
  const payersColumn = openCaseRunPayersSql(input.includePayers);
  const rows = await db
    .prepare(
      `SELECT run.model, run.variant, run.case_id, run.rep, run.status,
        run.platform_covered, run.result_usable, ${payersColumn}
      FROM json_each(?) AS wanted
      CROSS JOIN benchmark_case_runs AS run
        ON run.engine_identity = ? AND run.model = wanted.value ->> 0
          AND run.variant = wanted.value ->> 1${repFilter}
      WHERE run.status IN ('queued', 'running')${caseFilter}${slotRepFilter}`
    )
    .bind(
      JSON.stringify(tuples),
      input.engineIdentity,
      ...(input.repetitions === undefined ? [] : [input.repetitions]),
      ...(caseIds.length > 0 ? [JSON.stringify(caseIds)] : []),
      ...(reps.length > 0 ? [JSON.stringify(reps)] : [])
    )
    .all<OpenCaseRun & { model: string; variant: string }>();
  for (const row of rows.results) {
    const key = exactPairKey(row.model, variantFromStorage(row.variant));
    byPair.get(key)?.push({
      case_id: row.case_id,
      rep: row.rep,
      status: row.status,
      platform_covered: row.platform_covered,
      result_usable: row.result_usable,
      payers: row.payers,
    });
  }
  return byPair;
}

export async function readOpenCaseRuns(
  db: D1Database,
  input: {
    engineIdentity: string;
    pair: BenchmarkPair;
    /** Restrict to a staging slice; a maximal plan must not rescan the pair per batch. */
    caseIds?: readonly string[];
    reps?: readonly number[];
    /**
     * Whether callers need the distinct payer count. Staging only reads status and
     * platform coverage, so skipping the correlated payer subquery avoids one extra
     * probe per open case run.
     */
    includePayers?: boolean;
  }
): Promise<OpenCaseRun[]> {
  const caseIds = input.caseIds ?? [];
  const reps = input.reps ?? [];
  const caseFilter =
    caseIds.length > 0 ? ` AND run.case_id IN (SELECT value FROM json_each(?))` : '';
  const repFilter = reps.length > 0 ? ` AND run.rep IN (SELECT value FROM json_each(?))` : '';
  const payersColumn = openCaseRunPayersSql(input.includePayers);
  const rows = await db
    .prepare(
      `SELECT run.case_id, run.rep, run.status, run.platform_covered, run.result_usable,
        ${payersColumn}
      FROM benchmark_case_runs AS run
      WHERE run.engine_identity = ? AND run.model = ? AND run.variant = ?${caseFilter}${repFilter}`
    )
    .bind(
      input.engineIdentity,
      input.pair.model,
      variantToStorage(input.pair.variant),
      ...(caseIds.length > 0 ? [JSON.stringify(caseIds)] : []),
      ...(reps.length > 0 ? [JSON.stringify(reps)] : [])
    )
    .all<OpenCaseRun>();
  return rows.results;
}

// --- plan construction ---------------------------------------------------------------

export type PaidPlanDeps = {
  db: D1Database;
  env: { KILO_WEB_API_BASE_URL: string };
  fetchImpl?: typeof fetch;
  now?: number;
};

export type PaidPlanInput = {
  context: CustomRouterBenchmarkContext;
  /** Engine identity of the router's decider runs at plan time. */
  engineIdentity: string;
  /**
   * Reserved benchmark project id for this saved pool, derived by the web from the
   * authorized router row (`benchmarkProjectId`), never from client input.
   */
  projectId: string;
  /** Overrides the measured case list (tests and future revisions). */
  cases?: readonly MeasuredCase[];
  config?: BenchmarkConfig | null;
};

const TERMINAL_PAIR_DEFAULT_REASON =
  'This model is permanently failed in the benchmark registry; an operator must re-admit it.';

/**
 * Terminal (`status = 'unavailable'`) failure reasons for every concrete pair requested, in
 * one batched D1 query. The pair is `(router, model, variant, engine_identity)` — repetitions
 * are deliberately not part of eligibility, matching `classifyProfileAdmission` and the permit
 * path, whose re-admission clears `unavailable` at every repetition count of the current
 * engine. A map entry with a null value still names a terminal pair; callers substitute
 * {@link TERMINAL_PAIR_DEFAULT_REASON}.
 */
export async function readTerminalPairReasons(
  db: D1Database,
  input: { router: AutoRouter; engineIdentity: string; pairs: readonly BenchmarkPair[] }
): Promise<Map<string, string | null>> {
  const reasons = new Map<string, string | null>();
  if (input.pairs.length === 0) return reasons;
  const pairs = input.pairs.map(pair => [pair.model, variantToStorage(pair.variant)]);
  const rows = await db
    .prepare(
      `SELECT profile.model, profile.variant, profile.failure_reason
      FROM json_each(?) AS wanted
      JOIN benchmark_profiles AS profile
        ON ${permanentProfileFailureMatchSql('profile', {
          router: '?',
          model: 'wanted.value ->> 0',
          variant: 'wanted.value ->> 1',
          engineIdentity: '?',
        })}`
    )
    .bind(JSON.stringify(pairs), input.router, input.engineIdentity)
    .all<{ model: string; variant: string; failure_reason: string | null }>();
  for (const row of rows.results) {
    const key = exactPairKey(row.model, variantFromStorage(row.variant));
    if (!reasons.has(key)) reasons.set(key, row.failure_reason);
  }
  return reasons;
}

/**
 * Why this concrete pair cannot be benchmarked again, or null. Kept for callers that need a
 * single pair; the quote path batches the same predicate across all pairs.
 */
export async function terminalPairReason(
  db: D1Database,
  input: { router: AutoRouter; engineIdentity: string; pair: BenchmarkPair }
): Promise<string | null> {
  const reasons = await readTerminalPairReasons(db, {
    router: input.router,
    engineIdentity: input.engineIdentity,
    pairs: [input.pair],
  });
  const key = exactPairKey(input.pair.model, variantFromStorage(input.pair.variant));
  if (!reasons.has(key)) return null;
  return reasons.get(key) ?? TERMINAL_PAIR_DEFAULT_REASON;
}

/**
 * Every concrete gateway pair the worker can measure for this pool. Client entries and
 * entries the owner's CLI measures stay on the client eval path and are never charged
 * here. A gateway entry whose catalog alias has a target contributes that target, and the
 * alias/target pair is recorded so a later alias move invalidates the quote.
 */
function planPairs(
  context: CustomRouterBenchmarkContext,
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>
): { pairs: BenchmarkPair[]; aliases: { model: string; target: string }[] } | { blocked: string } {
  const clientEval = new Set(context.clientEvalEntryKeys);
  const pairs = new Map<string, BenchmarkPair>();
  const aliases = new Map<string, string>();
  const catalogIndex = createBenchmarkModelCatalogIndex(catalog);
  for (const entry of context.entries) {
    if (entry.kind !== 'gateway' || clientEval.has(customRouterEntryKey(entry))) continue;
    const resolved = catalogIndex.modelVariants(entry.model);
    if (!resolved)
      return { blocked: `Model ${entry.model} is not available in the benchmark catalog.` };
    // A resolved alias differs from the requested id; recording the alias and its concrete
    // target lets a later move invalidate the quote before any spend.
    if (entry.model !== resolved.model) aliases.set(entry.model, resolved.model);
    for (const variant of resolved.variants) {
      const unavailable = benchmarkPairUnavailability(catalog, {
        model: resolved.model,
        variant,
      });
      if (unavailable) return { blocked: unavailable.reason };
      const pair = { model: resolved.model, variant };
      pairs.set(exactPairKey(pair.model, pair.variant), pair);
    }
  }
  return {
    pairs: [...pairs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, pair]) => pair),
    aliases: [...aliases.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([model, target]) => ({ model, target })),
  };
}

/**
 * Build the immutable quote plan. Nothing here writes: a quote is a read-only computation,
 * so a pool edit, a subscription sync or an alias scan can never start spending.
 */
export async function buildPaidBenchmarkPlan(
  deps: PaidPlanDeps,
  input: PaidPlanInput
): Promise<PaidPlanOutcome> {
  const db = deps.db;
  const router = input.context.baseRouter;
  const suppliedConfig = input.config;
  const configPromise =
    suppliedConfig !== undefined && suppliedConfig !== null
      ? Promise.resolve(suppliedConfig)
      : getBenchmarkConfig(db, router);
  // Start the independent catalog fetch alongside the config read, and attach rejection
  // handling before awaiting config so a missing config does not leave a rejected fetch
  // unobserved. Catalog failure is still classified only after a config is available.
  const catalogPromise = fetchBenchmarkModelCatalog(
    { KILO_WEB_API_BASE_URL: deps.env.KILO_WEB_API_BASE_URL },
    deps.fetchImpl ?? fetch
  ).then(
    catalog => ({ ok: true as const, catalog }),
    () => ({ ok: false as const })
  );
  const config = await configPromise;
  if (!config)
    return { status: 'blocked', reason: 'Benchmark configuration is missing.', retryable: false };

  const catalogResult = await catalogPromise;
  if (!catalogResult.ok)
    return {
      status: 'blocked',
      reason: 'Benchmark model catalog is unavailable.',
      retryable: true,
    };
  const catalog = catalogResult.catalog;

  const resolved = planPairs(input.context, catalog);
  if ('blocked' in resolved)
    return { status: 'blocked', reason: resolved.blocked, retryable: false };
  if (resolved.pairs.length === 0) return { status: 'empty' };

  const revision = ACTIVE_MEASUREMENT_REVISION;
  const cases = input.cases ?? deciderCasesForRouter(router, revision);
  const caseIds = cases.map(benchCase => benchCase.id);
  const repetitions = resolveEffectivePolicy(config).deciderRepetitions;
  const minimums = minimumCaseRevisions(router, revision);
  const prices = catalogCandidatePrices(catalog);

  // A pair already measured ready at this engine identity and repetition count is serving
  // today: the routing table can rank it, so it is not asked for again just because the
  // measured case set grew (revision-3 probes, the pwd-base case). This read has no side
  // effects and creates no demand — only an unmeasured pair, or a new alias target the owner
  // selected, is quoted at the current revision. A `ready` row whose `run_id` is null or empty
  // names no measuring run, so it is not counted as serving here either (the same readiness
  // custom table assembly and alias promotion read): such a pair must not back a zero-cost
  // pin move.
  const [readyRows, terminalReasons] = await Promise.all([
    listReadyCurrentProfilesForEntries(
      db,
      { router, engineIdentity: input.engineIdentity, repetitions },
      resolved.pairs
    ),
    readTerminalPairReasons(db, {
      router,
      engineIdentity: input.engineIdentity,
      pairs: resolved.pairs,
    }),
  ]);
  const readyPairs = new Set(
    readyRows
      .filter(row => hasMeasuringRun(row.run_id))
      .map(row => exactPairKey(row.model, variantFromStorage(row.variant)))
  );

  // A model the registry diagnosed terminally (catalog-absent or its proven failure budget)
  // cannot ever be measured: refuse the quote with the reason instead of pricing work that
  // could not be admitted. Existing results and charges are untouched; other pairs still
  // serve and still quote.
  for (const pair of resolved.pairs) {
    const key = exactPairKey(pair.model, pair.variant);
    if (terminalReasons.has(key))
      return {
        status: 'blocked',
        reason: terminalReasons.get(key) ?? TERMINAL_PAIR_DEFAULT_REASON,
        retryable: false,
      };
  }

  const unreadyPairs = resolved.pairs.filter(
    pair => !readyPairs.has(exactPairKey(pair.model, pair.variant))
  );

  // Durable platform ownership is read once per quote for the pairs that actually need
  // pricing, and every pair's evidence is read with set-based queries in the same wave rather
  // than as a serial D1 waterfall per pair. Pairs that already serve need none of these reads.
  type PairEvidence = [StoredDraw[], OpenCaseRun[], Array<{ case_id: string; rep: number }>];
  let platformPairs = new Set<string>();
  const evidenceByPair = new Map<string, PairEvidence>();
  if (unreadyPairs.length > 0) {
    const [platform, drawsByPair, runsByPair, pendingsByPair] = await Promise.all([
      readPlatformRequestedPairs(db, {
        router,
        engineIdentity: input.engineIdentity,
        repetitions,
        pairs: unreadyPairs,
      }),
      readPairsStoredDraws(db, {
        router,
        engineIdentity: input.engineIdentity,
        repetitions,
        pairs: unreadyPairs,
        minimumRevisions: minimums,
      }),
      readPairsOpenCaseRuns(db, {
        engineIdentity: input.engineIdentity,
        pairs: unreadyPairs,
        repetitions,
      }),
      readPairsPendingOutputs(db, {
        router,
        engineIdentity: input.engineIdentity,
        repetitions,
        pairs: unreadyPairs,
        minimumRevisions: minimums,
      }),
    ]);
    platformPairs = platform;
    for (const pair of unreadyPairs) {
      const key = exactPairKey(pair.model, pair.variant);
      evidenceByPair.set(key, [
        drawsByPair.get(key) ?? [],
        runsByPair.get(key) ?? [],
        pendingsByPair.get(key) ?? [],
      ]);
    }
  }

  const counts: Record<PaidPlanCaseClass, number> = {
    reused: 0,
    covered: 0,
    shared: 0,
    exclusive: 0,
  };
  let estimateMicrodollars = 0;
  let maximumMicrodollars = 0;
  let servingPairs = 0;
  const planPairsOut: PaidPlanPair[] = [];
  const caseIndexById = new Map(caseIds.map((caseId, index) => [caseId, index]));
  const transcriptLengthMemo = createTranscriptLengthMemo();

  try {
    for (const pair of resolved.pairs) {
      const pairKey = exactPairKey(pair.model, pair.variant);
      if (readyPairs.has(pairKey)) {
        // Already serving: every slot counts as reused, nothing is priced, nothing is staged.
        servingPairs += 1;
        counts.reused += caseIds.length * repetitions;
        planPairsOut.push({
          model: pair.model,
          variant: variantToStorage(pair.variant),
          serving: true,
          missing: encodeBitset(bitsetBytes(caseIds.length * repetitions)),
          covered: encodeBitset(bitsetBytes(caseIds.length * repetitions)),
          cost: caseIds.map(() => 0),
        });
        continue;
      }
      const pairEvidence = evidenceByPair.get(pairKey);
      if (!pairEvidence) throw new Error('paid benchmark plan lost pair evidence');
      const [draws, runs, pendings] = pairEvidence;
      const reused = new Set<number>();
      for (const draw of draws) {
        const caseIndex = caseIndexById.get(draw.case_id);
        if (caseIndex !== undefined && draw.rep >= 0 && draw.rep < repetitions)
          reused.add(planSlotBit(caseIndex, repetitions, draw.rep));
      }
      // A slot whose only live evidence is a recoverable pending output is reused too: the run
      // adopts and grades it without a provider call, so quoting it as paid would be false.
      for (const pending of pendings) {
        const caseIndex = caseIndexById.get(pending.case_id);
        if (caseIndex !== undefined && pending.rep >= 0 && pending.rep < repetitions)
          reused.add(planSlotBit(caseIndex, repetitions, pending.rep));
      }
      const openBySlot = new Map(
        runs
          .filter(run => run.status === 'queued' || run.status === 'running')
          .flatMap(run => {
            const caseIndex = caseIndexById.get(run.case_id);
            return caseIndex === undefined || run.rep < 0 || run.rep >= repetitions
              ? []
              : [[planSlotBit(caseIndex, repetitions, run.rep), run] as const];
          })
      );
      const history = summariseCostHistory(draws);
      const pricing = prices.get(pair.model) ?? null;
      // Kilo owns this pair through the platform queue even before it materializes each case
      // run: those slots are covered, not charged, exactly as the runtime latch will make them.
      const platformOwned = platformPairs.has(pairKey);

      // Classify every slot of this pair first, so a case that is entirely reused or covered
      // never needs a price: a fully reused quote must stay $0 even for an unpriced model.
      const classes = new Map<number, { kind: PaidPlanCaseClass; payers: number }>();
      for (let caseIndex = 0; caseIndex < caseIds.length; caseIndex += 1) {
        for (let rep = 0; rep < repetitions; rep += 1) {
          const bit = planSlotBit(caseIndex, repetitions, rep);
          if (reused.has(bit)) {
            classes.set(bit, { kind: 'reused', payers: 0 });
            continue;
          }
          // Covered when Kilo already latched the case run, or when the raw pair itself is owned
          // by the live platform queue (the latch has simply not materialized it yet).
          const open = openBySlot.get(bit);
          if ((open && open.platform_covered === 1) || platformOwned)
            classes.set(bit, { kind: 'covered', payers: 0 });
          else if (open && open.payers > 0)
            classes.set(bit, { kind: 'shared', payers: open.payers });
          else classes.set(bit, { kind: 'exclusive', payers: 0 });
        }
      }

      const missingBits = bitsetBytes(caseIds.length * repetitions);
      const coveredBits = bitsetBytes(caseIds.length * repetitions);
      const cost: number[] = [];
      for (let caseIndex = 0; caseIndex < caseIds.length; caseIndex += 1) {
        const benchCase = cases[caseIndex];
        if (!benchCase) throw new Error('paid benchmark plan lost a case');
        let priced = false;
        for (let rep = 0; rep < repetitions; rep += 1) {
          const kind = classes.get(planSlotBit(caseIndex, repetitions, rep))?.kind;
          if (kind === 'shared' || kind === 'exclusive') priced = true;
        }
        if (!priced) {
          cost[caseIndex] = 0;
          continue;
        }
        const unit = caseCostMicrodollars(
          {
            pair,
            benchCase,
            history,
            pricing,
            longContext: 'longContext' in benchCase && benchCase.longContext !== undefined,
          },
          transcriptLengthMemo
        );
        if (unit === null)
          return {
            status: 'blocked',
            reason: `The catalog cannot price ${pair.model}${pair.variant ? ` (${pair.variant})` : ''}.`,
            retryable: true,
          };
        cost[caseIndex] = unit;
      }

      for (let caseIndex = 0; caseIndex < caseIds.length; caseIndex += 1) {
        const unit = cost[caseIndex] ?? 0;
        for (let rep = 0; rep < repetitions; rep += 1) {
          const bit = planSlotBit(caseIndex, repetitions, rep);
          const slot = classes.get(bit);
          if (!slot) continue;
          counts[slot.kind] += 1;
          if (slot.kind === 'reused') continue;
          setBit(missingBits, bit);
          if (slot.kind === 'covered') {
            setBit(coveredBits, bit);
            continue;
          }
          estimateMicrodollars +=
            slot.kind === 'shared' ? sharedShareMicrodollars(unit, slot.payers) : unit;
          maximumMicrodollars += unit;
        }
      }
      planPairsOut.push({
        model: pair.model,
        variant: variantToStorage(pair.variant),
        serving: false,
        missing: encodeBitset(missingBits),
        covered: encodeBitset(coveredBits),
        cost,
      });
    }
  } finally {
    transcriptLengthMemo.clear();
  }

  // A saved pool can keep serving an older concrete target than the alias now resolves to.
  // When every resolved pair already serves, the only work left is the owner's explicit
  // decision to move that pin, so it is quoted at zero: staging writes reused rows only, and
  // no case run, permit or usage can be created for it. Only a resolved alias with a saved
  // pin on a different target qualifies; a `measuredAs` entry never dispatches its own target.
  const pinMoves =
    servingPairs === resolved.pairs.length
      ? input.context.entries.flatMap(entry => {
          if (entry.kind !== 'gateway' || entry.measuredAs !== undefined) return [];
          if (!entry.model.startsWith('~') || entry.servingPin === undefined) return [];
          const resolvedTarget = resolved.aliases.find(alias => alias.model === entry.model);
          if (resolvedTarget === undefined || resolvedTarget.target === entry.servingPin.model)
            return [];
          return [resolvedTarget];
        })
      : [];
  // Nothing left to measure: an already-benchmarked pool serves without a quote at all, so
  // no quote row is written and no progress screen suggests a purchase. A pool with one
  // serving pair and one new target still quotes the new target only.
  if (servingPairs === resolved.pairs.length && pinMoves.length === 0) return { status: 'empty' };

  const plan: PaidBenchmarkPlan = {
    version: 1,
    router,
    engineIdentity: input.engineIdentity,
    revision,
    repetitions,
    caseIds,
    pairs: planPairsOut,
    counts,
    estimateMicrodollars,
    maximumMicrodollars,
    // A pin-move quote has no measured pair, so only the aliases it asks the owner to move are
    // published; a full quote keeps every alias it priced.
    aliases: servingPairs === resolved.pairs.length ? pinMoves : resolved.aliases,
    projectId: input.projectId,
  };
  // A quote row must stay far below D1's 2 MB row limit; refuse to write one that cannot.
  if (JSON.stringify(plan).length > 1_500_000)
    return {
      status: 'blocked',
      reason: 'This pool is too large to quote in one request.',
      retryable: false,
    };
  return { status: 'ready', plan };
}

/**
 * A quote that asks only to move a saved pin onto an alias target another measurement already
 * made usable. By construction every pair is `serving` (a plan with all pairs serving exists
 * only for a pin move), nothing is priced and nothing is measured, so its one effect is the
 * settlement callback that writes the pin.
 */
export function isPinOnlyPlan(plan: PaidBenchmarkPlan): boolean {
  return plan.pairs.length > 0 && plan.pairs.every(pair => pair.serving);
}

/** Refusal for a pin move whose ready evidence is gone: only a fresh estimate can re-serve it. */
export const SERVING_EVIDENCE_GONE_REASON =
  'The benchmark result this estimate relies on is gone; request a new estimate.';

/**
 * Whether the evidence a pin move depends on still exists: every alias this plan would publish
 * needs a confirmed target with a ready profile that names its measuring run, at the quoted
 * engine and repetition count.
 *
 * Only published targets are read, and a target counts once — any of its effort variants being
 * ready is enough, which is exactly the rule the settlement callback applies per alias. Two
 * narrower readings both broke real pools: requiring every plan pair let one withdrawn sibling
 * refuse a free move, and requiring every variant of the pinned target would refuse an alias the
 * callback publishes from its ready variant while a sibling variant is merely requeued. Either
 * way the owner was left with "request a new estimate", and that fresh estimate prices work the
 * click never authorized.
 */
export async function readServingPairsStillReady(
  db: D1Database,
  plan: Pick<PaidBenchmarkPlan, 'pairs' | 'aliases' | 'engineIdentity' | 'repetitions' | 'router'>
): Promise<boolean> {
  const pinned = new Set(plan.aliases.map(alias => alias.target));
  const targets = plan.pairs.filter(pair => pinned.has(pair.model));
  if (targets.length === 0) return false;
  const ready = await listReadyCurrentProfilesForEntries(
    db,
    { router: plan.router, engineIdentity: plan.engineIdentity, repetitions: plan.repetitions },
    targets.map(pair => ({ model: pair.model, variant: variantFromStorage(pair.variant) }))
  );
  const proven = new Set(
    ready
      // A ready row with no `run_id` (null or empty) names no measuring run, so it cannot be
      // ranked or bound to a summary — the same readiness table assembly and alias promotion
      // require, and the reason it is not serving evidence here.
      .filter(row => hasMeasuringRun(row.run_id))
      .map(row => row.model)
  );
  return [...pinned].every(model => proven.has(model));
}

/** Canonical JSON so two equal contexts compare equal whatever their key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

export function ownerOf(ownerType: 'user' | 'org', ownerId: string): PaidCreditOwner {
  return { ownerType: ownerType === 'org' ? 'organization' : 'user', ownerId };
}
