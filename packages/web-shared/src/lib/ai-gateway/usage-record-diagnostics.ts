import 'server-only';

import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pool } from '@kilocode/web-shared/lib/drizzle';
import { isSecretUnavailableError } from '@kilocode/web-shared/lib/server-secret';
import { getVercelExecutionRegion } from '@kilocode/worker-utils/vercel-execution-region';
import { AUTO_ROUTING_CLASSIFIER_MODEL } from '@kilocode/auto-routing-contracts';
import {
  CLASSIFICATION_SOURCE_CODES,
  ROUTING_OUTCOME_CODES,
  USAGE_WRITER_TELEMETRY,
} from '@kilocode/usage-contracts';
import type { RoutingUsageMetadata, UsageWriteSource } from '@kilocode/usage-contracts';
import type { CoreUsage, UsageMetaData, UsageRecordWriteOutcome } from './processUsage.types';
import { autoModelTier } from './auto-model';
import { routingLookupFields } from './routing-usage-lookups';

export {
  parseTraceContext,
  traceHeaders,
  type TraceContext,
} from '@kilocode/ai-gateway-secure-proxy-contracts';

type UsageRecordEntrypoint =
  (typeof USAGE_WRITER_TELEMETRY.entrypoints)[keyof typeof USAGE_WRITER_TELEMETRY.entrypoints];

export type UsageRecordObservationContext = {
  entrypoint: UsageRecordEntrypoint;
  writer_caller: UsageWriteSource | 'unknown';
  trace_id?: string;
};

function completionSuccessSampleRate(): number {
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv !== 'production') {
    if (vercelEnv) return 1;
    if (process.env.NODE_ENV !== 'production') return 1;
  }
  const raw = process.env.USAGE_RECORD_COMPLETION_SAMPLE_RATE;
  if (raw === undefined || raw.trim() === '') return 1;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 1;
}

type RoutingCoverageMetadata = RoutingUsageMetadata & Pick<UsageMetaData, 'auto_model'>;
type RoutingField = keyof RoutingUsageMetadata;

const classifierFields = [
  'context_complexity',
  'reasoning_complexity',
  'risk_level',
  'execution_mode',
  'requires_tools',
] as const satisfies readonly RoutingField[];

const rankingFields = [
  'fresh_pick_mode',
  'routing_mode_setting',
  'routing_mode_source',
  'fresh_pick_model',
  'routing_candidates',
  'routing_candidate_count',
] as const satisfies readonly RoutingField[];

function routingFieldCoverage(model: CoreUsage['model'], metadata: RoutingCoverageMetadata) {
  const { auto_model, routing_outcome, classification_source, model_switched, switch_reason } =
    metadata;
  const tier = autoModelTier(auto_model);
  if (
    tier === null ||
    model === AUTO_ROUTING_CLASSIFIER_MODEL ||
    routing_outcome === ROUTING_OUTCOME_CODES.unavailable
  )
    return {};

  // Use the same bounds as the persisted dictionary keys, including for HTTP-writer input.
  const fields = { ...metadata, ...routingLookupFields(metadata) };
  const hasDecision =
    routing_outcome === ROUTING_OUTCOME_CODES.auto ||
    fields.picked_model !== null ||
    fields.picked_variant !== null ||
    fields.routing_table_version !== null ||
    fields.fresh_pick_variant !== null ||
    fields.routing_mode_override !== null ||
    classification_source !== null ||
    model_switched !== null ||
    switch_reason !== null ||
    rankingFields.some(field => fields[field] !== null);
  const hasLabels = fields.task_type !== null || fields.subtask_type !== null;
  const hasClassification =
    classification_source !== CLASSIFICATION_SOURCE_CODES.sticky &&
    (classification_source === CLASSIFICATION_SOURCE_CODES.fresh ||
      classification_source === CLASSIFICATION_SOURCE_CODES.cache ||
      classifierFields.some(field => fields[field] !== null) ||
      (routing_outcome === ROUTING_OUTCOME_CODES.fallback && !hasDecision && hasLabels));

  // All-null routing metadata cannot establish coverage for legacy deliveries.
  if (routing_outcome === null && !hasDecision && !hasClassification && !hasLabels) return {};

  const expected: RoutingField[] = ['routing_outcome'];
  if (hasDecision || hasClassification || hasLabels) expected.push('task_type', 'subtask_type');
  if (hasDecision) {
    expected.push(
      'picked_model',
      'routing_table_version',
      'classification_source',
      ...rankingFields
    );
  }
  if (hasClassification) expected.push(...classifierFields);
  const { picked_model, fresh_pick_model, picked_variant, fresh_pick_variant, routing_candidates } =
    fields;
  const retainedIncumbent =
    (picked_model !== null && fresh_pick_model !== null && picked_model !== fresh_pick_model) ||
    (picked_variant !== null &&
      fresh_pick_variant !== null &&
      picked_variant !== fresh_pick_variant);
  if (
    model_switched !== null ||
    switch_reason !== null ||
    retainedIncumbent ||
    classification_source === CLASSIFICATION_SOURCE_CODES.sticky
  )
    expected.push('model_switched');
  if (model_switched === true || switch_reason !== null) expected.push('switch_reason');
  // An omitted candidate could be the winner. The list can prove a variant is expected
  // only when it covers the full ranking and every candidate has a variant.
  if (
    fresh_pick_variant !== null ||
    (routing_candidates !== null &&
      routing_candidates.length > 0 &&
      routing_candidates.length === fields.routing_candidate_count &&
      routing_candidates.every(candidate => candidate.variant !== null))
  )
    expected.push('fresh_pick_variant');
  if (
    fields.routing_mode_override !== null ||
    (fields.routing_mode_setting !== null &&
      fields.fresh_pick_mode !== null &&
      fields.routing_mode_setting !== fields.fresh_pick_mode)
  )
    expected.push('routing_mode_override');

  return {
    auto_routing_tier: tier,
    routing_fields_expected: expected,
    routing_fields_missing: expected.filter(field => fields[field] === null),
  };
}

/** Persistence completion signals shared by direct gateway writes and the HTTP writer. */
export async function observeUsageRecordCompletion(
  usage: Pick<CoreUsage, 'id' | 'created_at' | 'model'>,
  write: () => Promise<UsageRecordWriteOutcome | null>,
  context: UsageRecordObservationContext = {
    entrypoint: USAGE_WRITER_TELEMETRY.entrypoints.unknown,
    writer_caller: 'unknown',
  },
  metadata?: RoutingCoverageMetadata
): Promise<UsageRecordWriteOutcome | null> {
  const startedAt = performance.now();
  let outcome: 'recorded' | 'duplicate' | 'not_recorded' | 'error' =
    USAGE_WRITER_TELEMETRY.outcomes.error;
  try {
    const result = await write();
    outcome = result
      ? result.wasRedelivery
        ? USAGE_WRITER_TELEMETRY.outcomes.duplicate
        : USAGE_WRITER_TELEMETRY.outcomes.recorded
      : USAGE_WRITER_TELEMETRY.outcomes.notRecorded;
    return result;
  } finally {
    // Observability must not turn a completed write into a retry or replace its exception.
    try {
      const level =
        outcome === USAGE_WRITER_TELEMETRY.outcomes.recorded ||
        outcome === USAGE_WRITER_TELEMETRY.outcomes.duplicate
          ? 'info'
          : 'warn';
      const sampleRate = level === 'info' ? completionSuccessSampleRate() : 1;
      if (sampleRate === 1 || Math.random() < sampleRate) {
        const createdAt = Date.parse(usage.created_at);
        console[level](
          JSON.stringify({
            level,
            [USAGE_WRITER_TELEMETRY.fields.event]: USAGE_WRITER_TELEMETRY.events.completion,
            [USAGE_WRITER_TELEMETRY.fields.sampleRate]: sampleRate,
            usage_id: usage.id,
            [USAGE_WRITER_TELEMETRY.fields.outcome]: outcome,
            [USAGE_WRITER_TELEMETRY.fields.entrypoint]: context.entrypoint,
            [USAGE_WRITER_TELEMETRY.fields.writerCaller]: context.writer_caller,
            ...(context.trace_id === undefined ? {} : { trace_id: context.trace_id }),
            duration_ms: Math.round(performance.now() - startedAt),
            ...(Number.isFinite(createdAt)
              ? { event_age_ms: Math.max(0, Date.now() - createdAt) }
              : {}),
            execution_region: getVercelExecutionRegion(),
            ...(outcome === 'recorded' && metadata
              ? routingFieldCoverage(usage.model, metadata)
              : {}),
          })
        );
      }
    } catch {
      // Preserve both the original result and exception when logging is unavailable.
    }
  }
}

/**
 * Diagnostics for the Frankfurt-local usage write.
 *
 * `POST /api/internal/usage/record` records validation, queue admission (when
 * applicable), and awaited write phase durations. Its `usage_record_timing` line
 * includes total duration, the usage ID and outcome, in-process `pg` pool gauges
 * before and after the write, the sampled peak waiting count, pool capacity, and
 * process-lifetime event-loop delay. Pool gauges describe this runtime, not
 * Supavisor or fleet-wide capacity; event-loop delay is not request-scoped.
 *
 * The endpoint emits detailed timing for completed writes taking at least one
 * second, plus a 1% baseline sample of faster writes. These phase/pool diagnostics
 * are separate from `usage_record_completion` and its configurable success sample
 * rate. They measure local writer work, not queue delivery or full HTTP latency.
 * Timing emission must not change the write result or cause a retry.
 */

/**
 * Process-lifetime event-loop delay. Deliberately never reset: a sustained stall
 * is what we are looking for, and per-request windowing would need a timer of its
 * own on the very loop being measured.
 */
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();

const SLOW_EMIT_THRESHOLD_MS = 1_000;
const BASELINE_SAMPLE_RATE = 0.01;

export type UsageRecordPhase = { phase: string; ms: number };

export interface PhaseTimer {
  /** Closes the previous phase and records its duration. */
  mark(phase: string): void;
  phases(): UsageRecordPhase[];
  totalMs(): number;
}

export function createPhaseTimer(now: () => number = () => Date.now()): PhaseTimer {
  const start = now();
  let last = start;
  const recorded: UsageRecordPhase[] = [];
  return {
    mark(phase: string) {
      const at = now();
      recorded.push({ phase, ms: at - last });
      last = at;
    },
    phases: () => recorded,
    totalMs: () => now() - start,
  };
}

export type PoolGauges = {
  /** Connections the pool currently holds, idle or checked out. */
  total: number;
  idle: number;
  /** Requests queued for a connection. Non-zero means the pool is the bottleneck. */
  waiting: number;
};

export function readPoolGauges(): PoolGauges {
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  };
}

function eventLoopLagMs() {
  return {
    mean_ms: Math.round(eventLoopDelay.mean / 1e6),
    p99_ms: Math.round(eventLoopDelay.percentile(99) / 1e6),
    max_ms: Math.round(eventLoopDelay.max / 1e6),
  };
}

export type UsageRecordTiming = {
  usageId: string;
  outcome: 'recorded' | 'duplicate' | 'not_recorded' | 'unavailable';
  totalMs: number;
  traceId?: string;
  phases: UsageRecordPhase[];
  poolBefore: PoolGauges;
  poolAfter: PoolGauges;
  /** Highest `waitingCount` sampled during the request. */
  poolWaitingPeak: number;
};

export function shouldEmitUsageRecordTiming(
  totalMs: number,
  random: () => number = Math.random
): boolean {
  return totalMs >= SLOW_EMIT_THRESHOLD_MS || random() < BASELINE_SAMPLE_RATE;
}

/**
 * One structured line, queryable in Axiom without regex over a message blob.
 */
export function emitUsageRecordTiming(timing: UsageRecordTiming): void {
  console.log(
    JSON.stringify({
      type: 'usage_record_timing',
      usage_id: timing.usageId,
      outcome: timing.outcome,
      ...(timing.traceId === undefined ? {} : { trace_id: timing.traceId }),
      total_ms: timing.totalMs,
      phases: Object.fromEntries(timing.phases.map(({ phase, ms }) => [`${phase}_ms`, ms])),
      pool_before: timing.poolBefore,
      pool_after: timing.poolAfter,
      pool_waiting_peak: timing.poolWaitingPeak,
      pool_max: poolMax(),
      event_loop_lag: eventLoopLagMs(),
    })
  );
}

/**
 * `max` is not exposed on `pg.Pool` in the public types but is present on the
 * options object, and knowing it is what makes `waiting` interpretable.
 */
function poolMax(): number | null {
  const options = (pool as unknown as { options?: { max?: number } }).options;
  return typeof options?.max === 'number' ? options.max : null;
}

/**
 * Redacted description of a database error.
 *
 * A drizzle failure stringifies to `Failed query: <SQL>\nparams: <values>`. For
 * the usage write that is ~30KB and the values include the client IP, city, user
 * agent and JA4 digest — real end-user data in a log line that fired thousands of
 * times per minute. Never log or capture the raw error from this path; log this
 * instead.
 *
 * `detail` is also omitted: PostgreSQL puts the conflicting key values in it.
 */
export type DatabaseErrorDescription = {
  name: string | null;
  code: string | null;
  constraint: string | null;
  table: string | null;
  routine: string | null;
};

type PostgresErrorShape = {
  name?: unknown;
  code?: unknown;
  constraint?: unknown;
  table?: unknown;
  routine?: unknown;
  cause?: unknown;
};

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const DATABASE_UNAVAILABLE_CODES: Record<string, true> = {
  // PostgreSQL connection exception class (`08xxx`) is matched by prefix below.
  // Server shutdown, cannot-connect-now, and connection-limit failures.
  '57P01': true,
  '57P02': true,
  '57P03': true,
  '57P04': true,
  '57P05': true,
  '57P06': true,
  '53300': true,
  '53400': true,
  // Node network errors surfaced through `pg`.
  ECONNREFUSED: true,
  ECONNRESET: true,
  ECONNABORTED: true,
  EPIPE: true,
  ETIMEDOUT: true,
  ENOTFOUND: true,
  EAI_AGAIN: true,
  EHOSTUNREACH: true,
  ENETUNREACH: true,
};

const DATABASE_UNAVAILABLE_MESSAGE =
  /timeout exceeded when trying to connect|connection terminated unexpectedly|connection terminated due to connection timeout/i;

/**
 * Whether a usage write failed because a required dependency (STS for the database
 * URL, or the PostgreSQL connection itself) is unavailable. Such a failure is not
 * resolvable by an immediate in-handler retry; the HTTP writer reports it as a
 * retryable 503 so the queue applies backoff instead of burning retry budget.
 */
export function isDependencyUnavailableError(error: unknown): boolean {
  if (isSecretUnavailableError(error)) return true;
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const candidate = current as Error & { code?: unknown };
    if (
      typeof candidate.code === 'string' &&
      (candidate.code.startsWith('08') || DATABASE_UNAVAILABLE_CODES[candidate.code] === true)
    ) {
      return true;
    }
    // Drizzle wraps driver failures in `Failed query: <SQL>\nparams: <values>`, whose
    // message includes user-controlled prompt and parameter text. Only the cause or
    // another non-wrapper error may match on message.
    const isDrizzleWrapper =
      candidate.name === 'DrizzleQueryError' || candidate.message.startsWith('Failed query:');
    if (!isDrizzleWrapper && DATABASE_UNAVAILABLE_MESSAGE.test(candidate.message)) return true;
    current = candidate.cause;
  }
  return false;
}

export function describeDatabaseError(error: unknown): DatabaseErrorDescription {
  // drizzle wraps the driver error, so the fields we want sit on `cause`. Walk a
  // bounded chain rather than assuming a fixed depth.
  let current: unknown = error;
  let name: string | null = null;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    const candidate = current as PostgresErrorShape;
    name ??= stringOrNull(candidate.name);
    const code = stringOrNull(candidate.code);
    if (code !== null) {
      return {
        // The outermost name identifies the failure class (`DrizzleQueryError`);
        // the driver's own name is just "error" and says nothing.
        name: name ?? stringOrNull(candidate.name),
        code,
        constraint: stringOrNull(candidate.constraint),
        table: stringOrNull(candidate.table),
        routine: stringOrNull(candidate.routine),
      };
    }
    current = candidate.cause;
  }
  return { name, code: null, constraint: null, table: null, routine: null };
}

/**
 * The frames of `error`'s stack under a caller-supplied header.
 *
 * V8 renders `error.stack` as `${name}: ${message}` followed by the frames, so
 * copying a stack verbatim onto a redacted error re-embeds the message it was
 * redacting — for this path, ~30KB of interpolated statement including the
 * client IP and user agent. Dropping the header keeps the throw site, which
 * `Error.captureStackTrace` on the replacement would lose.
 *
 * The header is removed by exact `${name}: ${message}` prefix, never by searching
 * for the first frame-shaped line. That search is unsafe here because the message
 * embeds client-controlled values such as `http_user_agent`: one containing a
 * stack trace puts a line matching `/^\s+at\s/` inside the message, and slicing
 * from it carries the rest of the parameters, client IP included, into the
 * result.
 *
 * Fails closed. If the stack does not start with the expected header the message
 * boundary is unknown, so no frames are emitted at all; `describeDatabaseError`
 * still supplies the actionable code and constraint. Losing a throw site is
 * cheaper than leaking end-user data.
 */
export function stackFramesUnderHeader(error: unknown, header: string): string {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return header;
  const originalHeader = error.message.length > 0 ? `${error.name}: ${error.message}` : error.name;
  if (!error.stack.startsWith(originalHeader)) return header;
  // Belt and braces: after an exact strip nothing but frames can remain, but a
  // message mutated after construction would slip through, so keep only lines
  // that are actually frames.
  const frames = error.stack
    .slice(originalHeader.length)
    .split('\n')
    .filter(line => /^\s+at\s/.test(line));
  return frames.length > 0 ? `${header}\n${frames.join('\n')}` : header;
}

/** PostgreSQL `unique_violation`. */
const UNIQUE_VIOLATION = '23505';

/**
 * Tables keyed by the per-delivery usage id. The v2 key also includes the fixed
 * timestamp, and PostgreSQL usually reports the leaf that rejected the insert.
 */
const USAGE_IDENTITY_TABLES = new Set([
  'microdollar_usage',
  'microdollar_usage_metadata',
  'microdollar_usage_v2',
]);
const USAGE_V2_LEAF = /^microdollar_usage_v2_\d{4}_\d{2}$/;

/**
 * `microdollar_usage`'s primary key predates the current naming convention, so it
 * carries a generated name while every deduplicated lookup table uses
 * `<table>_pkey`. Matched exactly, as a fallback for drivers that report
 * `constraint` without `table`.
 */
const USAGE_PRIMARY_KEY_CONSTRAINTS = new Set([
  'PK_a71b90d910e7882358c3defe8e2',
  'microdollar_usage_metadata_pkey',
  'microdollar_usage_v2_id_created_at_pk',
]);

/**
 * Only an identity conflict warrants recovering an existing usage row. Retrying the
 * same ID would collide again. A lookup-table conflict does not prove a prior debit.
 */
export function isUsageRowConflict(error: unknown): boolean {
  const described = describeDatabaseError(error);
  if (described.code !== UNIQUE_VIOLATION) return false;
  if (described.table !== null) {
    return USAGE_IDENTITY_TABLES.has(described.table) || USAGE_V2_LEAF.test(described.table);
  }
  const { constraint } = described;
  return (
    constraint !== null &&
    (USAGE_PRIMARY_KEY_CONSTRAINTS.has(constraint) ||
      (constraint.endsWith('_pkey') && USAGE_V2_LEAF.test(constraint.slice(0, -5))))
  );
}
