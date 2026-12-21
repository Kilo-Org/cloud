/**
 * The five read-only invariants (Phase 1.2).
 *
 * Each definition pairs a read-only SQL/data spec (the query a future reader
 * runs against the replica; every spec is a single SELECT) with a pure
 * row-to-signal evaluator. Row payloads are validated with Zod at this
 * boundary, so a schema drift upstream fails closed as a `schema_error`
 * result instead of being read as "no violations".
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

export const ByokBillingRowSchema = z
  .object({
    requestId: z.string().min(1),
    credentialSource: z.enum(['byok', 'managed']),
    outcome: z.enum(['completed', 'errored', 'cancelled']),
    billedSource: z.enum(['byok', 'managed', 'none']),
    billedAmountMicrousd: z.number().int().nonnegative(),
  })
  .strict();
export type ByokBillingRow = z.infer<typeof ByokBillingRowSchema>;

export const DisconnectRowSchema = z
  .object({
    requestId: z.string().min(1),
    disconnectedMidstream: z.boolean(),
    cancelledAtMs: z.number().int().nonnegative().nullable(),
    finishReason: z.string().nullable(),
  })
  .strict();
export type DisconnectRow = z.infer<typeof DisconnectRowSchema>;

export const LiveSessionRowSchema = z
  .object({
    sessionId: z.string().min(1),
    status: z.enum(['live', 'ended', 'errored']),
    lastActivityAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type LiveSessionRow = z.infer<typeof LiveSessionRowSchema>;

export const OutboxRowSchema = z
  .object({
    outboxId: z.string().min(1),
    status: z.enum(['pending', 'delivered', 'dead']),
    attempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
  })
  .strict();
export type OutboxRow = z.infer<typeof OutboxRowSchema>;

export const JobRowSchema = z
  .object({
    jobName: z.string().min(1),
    runningSinceMs: z.number().int().nonnegative().nullable(),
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

type InvariantDefinition<Row> = {
  id: InvariantId;
  surface: Surface;
  mechanism: string;
  failure: string;
  description: string;
  /** Read-only spec for the replica reader. A single SELECT, no writes. */
  sql: string;
  rowSchema: z.ZodType<Row>;
  isViolating: (row: Row, nowMs: number) => boolean;
};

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
    sql: [
      'SELECT request_id, credential_source, outcome, billed_source, billed_amount_microusd',
      'FROM gateway_requests',
      "WHERE credential_source = 'byok' AND outcome = 'errored'",
      "  AND billed_source = 'managed' AND billed_amount_microusd > 0",
      'ORDER BY created_at DESC LIMIT 500',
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
      'A request that disconnected mid-stream must record when it was cancelled, so billing and retry logic can tell a client abort from a lost stream.',
    sql: [
      'SELECT request_id, disconnected_midstream, cancelled_at, finish_reason',
      'FROM gateway_requests',
      'WHERE disconnected_midstream = true AND cancelled_at IS NULL',
      'ORDER BY created_at DESC LIMIT 500',
    ].join('\n'),
    rowSchema: DisconnectRowSchema,
    isViolating: row => row.disconnectedMidstream && row.cancelledAtMs === null,
  }),
  live_session_null_last_activity: defineInvariant({
    id: 'live_session_null_last_activity',
    surface: 'api',
    mechanism: 'invariant:live_session_null_last_activity',
    failure: 'live_session_missing_last_activity_timestamp',
    description:
      'A live session must carry a last-activity timestamp; without one, liveness and reaping decisions have no input.',
    sql: [
      'SELECT session_id, status, last_activity_at',
      'FROM sessions',
      "WHERE status = 'live' AND last_activity_at IS NULL",
      'ORDER BY created_at DESC LIMIT 500',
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
      'UTS outbox rows that exhausted their delivery attempts sit dead instead of delivered; any such row means an identity event never reached its consumer.',
    sql: [
      'SELECT outbox_id, status, attempts, max_attempts',
      'FROM uts_outbox',
      "WHERE status = 'dead' AND attempts >= max_attempts",
      'ORDER BY created_at ASC LIMIT 500',
    ].join('\n'),
    rowSchema: OutboxRowSchema,
    isViolating: row => row.status === 'dead' && row.attempts >= row.maxAttempts,
  }),
  stuck_job_zero_completions: defineInvariant({
    id: 'stuck_job_zero_completions',
    surface: 'worker',
    mechanism: 'invariant:stuck_job_zero_completions',
    failure: 'scheduled_job_running_past_two_intervals_without_completions',
    description:
      'A scheduled job that has been running for more than two of its own intervals with zero completions in the window is stuck, not slow.',
    sql: [
      'SELECT job_name, running_since, completions_in_window, expected_interval_minutes',
      'FROM job_health',
      'WHERE running_since IS NOT NULL AND completions_in_window = 0',
      'ORDER BY running_since ASC LIMIT 500',
    ].join('\n'),
    rowSchema: JobRowSchema,
    isViolating: (row, nowMs) =>
      row.runningSinceMs !== null &&
      row.completionsInWindow === 0 &&
      nowMs - row.runningSinceMs > 2 * row.expectedIntervalMinutes * 60 * 1000,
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
        windowMinutes,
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
