/**
 * The five read-only invariants (Phase 1.2).
 *
 * Each definition pairs a read-only query spec with a pure row-to-signal
 * evaluator. Postgres specs run against the replica and name only real
 * Drizzle tables from `packages/db/src/schema.ts`; every selected column is
 * aliased (`AS "requestId"`, timestamps via
 * `FLOOR(EXTRACT(EPOCH FROM col) * 1000)::bigint`) so raw rows match the
 * strict camelCase Zod row schemas 1-for-1. The stuck-job invariant's source
 * lives in Axiom job lifecycle events, so its spec is an APL template marked
 * `source: 'axiom'` instead of a fictional SQL table. Row payloads are
 * validated with Zod at this boundary, so a schema drift upstream fails
 * closed as a `schema_error` result instead of being read as "no violations".
 */
import { z } from 'zod';

import { computeSignalFingerprint, type Surface } from '@kilocode/app-shared/observability';

import type { SignalFinding } from './detectors';

export const INVARIANT_IDS = [
  'byok_errored_billed_managed',
  'midstream_disconnect_cancelled_null',
  'live_session_null_last_activity',
  'uts_outbox_dead_rows',
  'stuck_job_zero_completions',
] as const;
export type InvariantId = (typeof INVARIANT_IDS)[number];

// PostgreSQL `bigint` values arrive from `pg` as numeric strings. Accept only
// safe nonnegative integers as numbers or digit-only numeric strings so
// malformed values fail closed instead of coercing through `Number()`.
const NonNegativePgIntSchema = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative().refine(Number.isSafeInteger, 'must be a safe integer'));

export const ByokBillingRowSchema = z
  .object({
    requestId: z.string().min(1),
    credentialSource: z.enum(['byok', 'managed']),
    outcome: z.enum(['completed', 'errored', 'cancelled']),
    billedSource: z.enum(['byok', 'managed', 'none']),
    billedAmountMicrousd: NonNegativePgIntSchema,
  })
  .strict();
export type ByokBillingRow = z.infer<typeof ByokBillingRowSchema>;

export const DisconnectRowSchema = z
  .object({
    requestId: z.string().min(1),
    streamed: z.boolean().nullable(),
    cancelled: z.boolean().nullable(),
    finishReason: z.string().nullable(),
  })
  .strict();
export type DisconnectRow = z.infer<typeof DisconnectRowSchema>;

export const LiveSessionRowSchema = z
  .object({
    sessionId: z.string().min(1),
    status: z.enum(['live', 'ended', 'errored']),
    lastActivityAtMs: NonNegativePgIntSchema.nullable(),
  })
  .strict();
export type LiveSessionRow = z.infer<typeof LiveSessionRowSchema>;

export const OutboxRowSchema = z
  .object({
    outboxId: z.string().min(1),
    status: z.enum(['pending', 'dead']),
    attempts: z.number().int().nonnegative(),
    deadReason: z.string().nullable(),
  })
  .strict();
export type OutboxRow = z.infer<typeof OutboxRowSchema>;

export const JobRowSchema = z
  .object({
    jobName: z.string().min(1),
    lastCompletedMs: z.number().int().nonnegative().nullable(),
    completionsInWindow: z.number().int().nonnegative(),
    expectedIntervalMinutes: z.number().positive(),
  })
  .strict();
export type JobRow = z.infer<typeof JobRowSchema>;

export type InvariantRows = {
  byok_errored_billed_managed: ByokBillingRow[];
  midstream_disconnect_cancelled_null: DisconnectRow[];
  live_session_null_last_activity: LiveSessionRow[];
  uts_outbox_dead_rows: OutboxRow[];
  stuck_job_zero_completions: JobRow[];
};

export type InvariantEvaluation =
  | { kind: 'compliant'; invariantId: InvariantId; checkedRows: number }
  | { kind: 'violation'; invariantId: InvariantId; finding: SignalFinding }
  | { kind: 'schema_error'; invariantId: InvariantId; issues: string[] };

export type InvariantSource = 'postgres' | 'axiom';

type InvariantDefinition<Row> = {
  id: InvariantId;
  surface: Surface;
  mechanism: string;
  failure: string;
  description: string;
  source: InvariantSource;
  /**
   * Bounded `created_at` lookback for usage-table specs, in minutes. The
   * number is baked into the constant SQL below at module load (no runtime
   * input reaches the query), and findings report it as `windowMinutes`.
   */
  lookbackMinutes?: number;
  /** Read-only spec. Postgres: a single SELECT. Axiom: an APL template. */
  query: string;
  rowSchema: z.ZodType<Row>;
  isViolating: (row: Row, nowMs: number) => boolean;
};

/** One day, shared by the usage-table specs that order by `created_at`. */
const USAGE_LOOKBACK_MINUTES = 1440;

function defineInvariant<Row>(definition: InvariantDefinition<Row>): InvariantDefinition<Row> {
  return definition;
}

export const INVARIANTS: {
  byok_errored_billed_managed: InvariantDefinition<ByokBillingRow>;
  midstream_disconnect_cancelled_null: InvariantDefinition<DisconnectRow>;
  live_session_null_last_activity: InvariantDefinition<LiveSessionRow>;
  uts_outbox_dead_rows: InvariantDefinition<OutboxRow>;
  stuck_job_zero_completions: InvariantDefinition<JobRow>;
} = {
  byok_errored_billed_managed: defineInvariant({
    id: 'byok_errored_billed_managed',
    surface: 'gateway',
    mechanism: 'invariant:byok_errored_billed_managed',
    failure: 'errored_byok_request_billed_against_managed_credit',
    description: 'An errored request served with a BYOK credential must never bill managed credit.',
    source: 'postgres',
    lookbackMinutes: USAGE_LOOKBACK_MINUTES,
    // `microdollar_usage.cost` is the amount charged against managed credit;
    // `microdollar_usage_metadata` (joined on the shared request id) carries
    // the BYOK and cancellation flags. `has_error` after a cancellation is a
    // client abort, not an errored charge, so outcome checks it first.
    query: [
      'SELECT u.id::text AS "requestId",',
      "  CASE WHEN m.is_user_byok THEN 'byok' ELSE 'managed' END AS \"credentialSource\",",
      "  CASE WHEN m.cancelled THEN 'cancelled' WHEN u.has_error THEN 'errored' ELSE 'completed' END AS \"outcome\",",
      "  CASE WHEN u.cost > 0 THEN 'managed' ELSE 'none' END AS \"billedSource\",",
      '  u.cost::double precision AS "billedAmountMicrousd"',
      'FROM "microdollar_usage" u',
      'JOIN "microdollar_usage_metadata" m ON m.id = u.id',
      `WHERE u.created_at >= now() - interval '${USAGE_LOOKBACK_MINUTES} minutes'`,
      '  AND m.is_user_byok IS TRUE AND u.has_error IS TRUE',
      '  AND (m.cancelled IS NOT TRUE) AND u.cost > 0',
      'ORDER BY u.created_at DESC LIMIT 500',
    ].join('\n'),
    rowSchema: ByokBillingRowSchema,
    isViolating: row =>
      row.credentialSource === 'byok' &&
      row.outcome === 'errored' &&
      row.billedSource === 'managed' &&
      row.billedAmountMicrousd > 0,
  }),
  midstream_disconnect_cancelled_null: defineInvariant({
    id: 'midstream_disconnect_cancelled_null',
    surface: 'gateway',
    mechanism: 'invariant:midstream_disconnect_cancelled_null',
    failure: 'midstream_disconnect_without_cancellation_record',
    description:
      'A streamed request that ends with no finish reason and an unknown (NULL) cancellation flag lost its terminal record mid-stream, so billing and retry logic cannot tell a client abort from a lost stream.',
    source: 'postgres',
    lookbackMinutes: USAGE_LOOKBACK_MINUTES,
    // `microdollar_usage_metadata` carries `streamed` / `cancelled` and the
    // `finish_reason` dictionary join; there is no cancelled-at timestamp.
    query: [
      'SELECT m.id::text AS "requestId",',
      '  m.streamed AS "streamed",',
      '  m.cancelled AS "cancelled",',
      '  fr.finish_reason AS "finishReason"',
      'FROM "microdollar_usage_metadata" m',
      'LEFT JOIN "finish_reason" fr ON fr.finish_reason_id = m.finish_reason_id',
      `WHERE m.created_at >= now() - interval '${USAGE_LOOKBACK_MINUTES} minutes'`,
      '  AND m.streamed IS TRUE AND m.cancelled IS NULL AND fr.finish_reason IS NULL',
      'ORDER BY m.created_at DESC LIMIT 500',
    ].join('\n'),
    rowSchema: DisconnectRowSchema,
    isViolating: row =>
      row.streamed === true && row.cancelled === null && row.finishReason === null,
  }),
  live_session_null_last_activity: defineInvariant({
    id: 'live_session_null_last_activity',
    surface: 'api',
    mechanism: 'invariant:live_session_null_last_activity',
    failure: 'live_session_missing_last_activity_timestamp',
    description:
      'A live session must carry a last-activity timestamp; without one, liveness and reaping decisions have no input.',
    source: 'postgres',
    // Live means the live-roster claim on `cli_sessions_v2` is current: a
    // claim incarnation whose fence still matches and whose lease is unexpired.
    query: [
      'SELECT s.session_id AS "sessionId",',
      '  CASE WHEN s.live_roster_claim_incarnation IS NOT NULL',
      '    AND s.live_roster_claim_fence = s.live_roster_fence',
      "    AND s.live_roster_lease_expires_at > now() THEN 'live' ELSE 'ended' END AS \"status\",",
      '  FLOOR(EXTRACT(EPOCH FROM s.last_activity_at) * 1000)::bigint AS "lastActivityAtMs"',
      'FROM "cli_sessions_v2" s',
      'WHERE s.last_activity_at IS NULL',
      '  AND s.live_roster_claim_incarnation IS NOT NULL',
      '  AND s.live_roster_claim_fence = s.live_roster_fence',
      '  AND s.live_roster_lease_expires_at > now()',
      'ORDER BY s.created_at DESC LIMIT 500',
    ].join('\n'),
    rowSchema: LiveSessionRowSchema,
    isViolating: row => row.status === 'live' && row.lastActivityAtMs === null,
  }),
  uts_outbox_dead_rows: defineInvariant({
    id: 'uts_outbox_dead_rows',
    surface: 'worker',
    mechanism: 'invariant:uts_outbox_dead_rows',
    failure: 'uts_outbox_rows_exhausted_retries_without_delivery',
    description:
      'UTS outbox rows marked dead sit undelivered; a readiness-blocking dead row means an identity event never reached its consumer.',
    source: 'postgres',
    // `web_uts_authority.uts_web_authority_outbox`: dead is `dead_reason`
    // non-null (there is no status/max-attempts column; delivered rows are
    // deleted). The WHERE mirrors the readiness-blocking partial index:
    // retired organization/membership streams and credential-recovery rows
    // are expected dead rows, not delivery failures.
    query: [
      'SELECT o.operation_id::text AS "outboxId",',
      "  CASE WHEN o.dead_reason IS NOT NULL THEN 'dead' ELSE 'pending' END AS \"status\",",
      '  o.attempts AS "attempts",',
      '  o.dead_reason AS "deadReason"',
      'FROM "web_uts_authority"."uts_web_authority_outbox" o',
      'WHERE o.dead_reason IS NOT NULL',
      "  AND o.dead_reason <> 'credential_recovery_required'",
      "  AND NOT (o.stream = 'organization' OR o.kind IN ('membership', 'sso-organization'))",
      'ORDER BY o.due_at ASC LIMIT 500',
    ].join('\n'),
    rowSchema: OutboxRowSchema,
    isViolating: row => row.status === 'dead' && row.deadReason !== null,
  }),
  stuck_job_zero_completions: defineInvariant({
    id: 'stuck_job_zero_completions',
    surface: 'worker',
    mechanism: 'invariant:stuck_job_zero_completions',
    failure: 'scheduled_job_running_past_two_intervals_without_completions',
    description:
      'A scheduled job with an established completion cadence whose last successful completion is older than two of its own intervals, with zero successful completions in the recent window, is stuck, not slow.',
    source: 'axiom',
    // Aligned with the real `scheduled_job.completed` v1 contract in
    // `packages/worker-utils/src/scheduled-job-observability.ts`
    // (`event_name`, `event_version`, `job_name`, `outcome`): the contract
    // emits completion events only, so cadence is derived from successful
    // completions themselves. {start} must be a long lookback covering
    // long-running jobs (days, several expected intervals) or slow jobs
    // never establish a baseline; {recentStart} bounds the recent window.
    query: [
      "['{dataset}']",
      '| where _time between (datetime({start}) .. datetime({end}))',
      "  and event_name == 'scheduled_job.completed' and event_version == 1",
      "  and outcome == 'succeeded' and isnotempty(job_name)",
      '| summarize',
      "    lastCompletedMs=tolong(datetime_diff('millisecond', todatetime(max(_time)), datetime(1970-01-01))),",
      "    firstCompletedMs=tolong(datetime_diff('millisecond', todatetime(min(_time)), datetime(1970-01-01))),",
      '    baselineCompletions=count(),',
      '    completionsInWindow=countif(_time >= datetime({recentStart}))',
      '  by jobName=job_name',
      '| where baselineCompletions > 1 and completionsInWindow == 0',
      '| extend expectedIntervalMinutes=(lastCompletedMs - firstCompletedMs) / 60000.0 / (baselineCompletions - 1)',
      '| where expectedIntervalMinutes > 0',
      '| project jobName, lastCompletedMs, completionsInWindow, expectedIntervalMinutes',
      '| sort by lastCompletedMs asc',
      '| take 500',
    ].join('\n'),
    rowSchema: JobRowSchema,
    isViolating: (row, nowMs) =>
      row.lastCompletedMs !== null &&
      row.completionsInWindow === 0 &&
      nowMs - row.lastCompletedMs > 2 * row.expectedIntervalMinutes * 60 * 1000,
  }),
};

function evaluateDefinition<Row>(
  definition: InvariantDefinition<Row>,
  rawRows: unknown,
  nowMs: number,
  windowMinutes: number
): InvariantEvaluation {
  const parsed = z.array(definition.rowSchema).max(5000).safeParse(rawRows);
  if (!parsed.success) {
    return {
      kind: 'schema_error',
      invariantId: definition.id,
      issues: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`),
    };
  }
  const violations = parsed.data.filter(row => definition.isViolating(row, nowMs));
  if (violations.length === 0) {
    return { kind: 'compliant', invariantId: definition.id, checkedRows: parsed.data.length };
  }
  return {
    kind: 'violation',
    invariantId: definition.id,
    finding: {
      detectorId: 'invariant',
      signalClass: 'E',
      fingerprint: computeSignalFingerprint({
        surface: definition.surface,
        mechanism: definition.mechanism,
        failure: definition.failure,
      }),
      surface: definition.surface,
      severity: 'ticket',
      mechanism: definition.mechanism,
      failure: definition.failure,
      evidence: {
        distinctActors: 0,
        okCount: parsed.data.length - violations.length,
        failCount: violations.length,
        windowMinutes: definition.lookbackMinutes ?? windowMinutes,
      },
    },
  };
}

/**
 * Evaluate one invariant against untrusted rows. A schema mismatch returns
 * `schema_error` (fail closed), never `compliant`.
 */
export function evaluateInvariant(
  invariantId: InvariantId,
  rawRows: unknown,
  args: { nowMs: number; windowMinutes?: number }
): InvariantEvaluation {
  const windowMinutes = args.windowMinutes ?? 60;
  switch (invariantId) {
    case 'byok_errored_billed_managed':
      return evaluateDefinition(
        INVARIANTS.byok_errored_billed_managed,
        rawRows,
        args.nowMs,
        windowMinutes
      );
    case 'midstream_disconnect_cancelled_null':
      return evaluateDefinition(
        INVARIANTS.midstream_disconnect_cancelled_null,
        rawRows,
        args.nowMs,
        windowMinutes
      );
    case 'live_session_null_last_activity':
      return evaluateDefinition(
        INVARIANTS.live_session_null_last_activity,
        rawRows,
        args.nowMs,
        windowMinutes
      );
    case 'uts_outbox_dead_rows':
      return evaluateDefinition(
        INVARIANTS.uts_outbox_dead_rows,
        rawRows,
        args.nowMs,
        windowMinutes
      );
    case 'stuck_job_zero_completions':
      return evaluateDefinition(
        INVARIANTS.stuck_job_zero_completions,
        rawRows,
        args.nowMs,
        windowMinutes
      );
  }
}
