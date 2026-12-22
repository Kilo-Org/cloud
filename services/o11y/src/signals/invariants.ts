/**
 * The read-only invariants, run hourly by `invariant-runner.ts`.
 *
 * Each definition pairs a constant read-only query spec with a pure
 * row-to-signal evaluator. Postgres specs name only real Drizzle tables from
 * `packages/db/src/schema.ts`; every selected column is aliased
 * (`AS "checkedRequests"`, timestamps via
 * `FLOOR(EXTRACT(EPOCH FROM col) * 1000)::bigint`) so raw rows match the
 * strict camelCase Zod row schemas 1-for-1. The stuck-job invariant's source
 * lives in Axiom job lifecycle events, so its spec is an APL template marked
 * `source: 'axiom'` instead of a fictional SQL table. Row payloads are
 * validated with Zod at this boundary, so a schema drift upstream fails
 * closed as a `schema_error` result instead of being read as "no violations".
 * Queries return counts and bounded row sets only; findings carry evidence
 * counts, never row values.
 */
import { z } from 'zod';

import { computeSignalFingerprint, type Surface } from '@kilocode/app-shared/observability';

import type { SignalFinding } from './detectors';

export const INVARIANT_IDS = [
  'byok_covered_model_billed_managed',
  'live_session_null_last_activity',
  'uts_outbox_dead_rows',
  'stuck_job_zero_completions',
] as const;
export type InvariantId = (typeof INVARIANT_IDS)[number];

/**
 * Trailing-24h managed spend (microusd) on BYOK-transitioned personal usage
 * at or above which the BYOK invariant fires. Deliberately far above what a
 * single intentional disconnect spends before the owner notices, so routine
 * key removal stays silent and only sustained silent fallback pages.
 */
export const BYOK_TRANSITION_ALERT_COST_MICROUSD = 20_000_000;

// PostgreSQL `bigint` values arrive from `pg` as numeric strings.
const pgCount = z.coerce.number().int().nonnegative();

export const ByokBillingRowSchema = z
  .object({
    transitionedCostMicrousd: pgCount,
    transitionedRequests: pgCount,
    transitionedUsers: pgCount,
    checkedRequests: pgCount,
  })
  .strict();
export type ByokBillingRow = z.infer<typeof ByokBillingRowSchema>;

export const LiveSessionRowSchema = z
  .object({
    sessionId: z.string().min(1),
    status: z.enum(['live', 'ended', 'errored']),
    // `::bigint` epoch millis arrive from `pg` as a numeric string.
    lastActivityAtMs: z.coerce.number().int().nonnegative().nullable(),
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
  byok_covered_model_billed_managed: ByokBillingRow[];
  live_session_null_last_activity: LiveSessionRow[];
  uts_outbox_dead_rows: OutboxRow[];
  stuck_job_zero_completions: JobRow[];
};

export type InvariantEvaluation =
  | { kind: 'compliant'; invariantId: InvariantId; checkedRows: number }
  | { kind: 'violation'; invariantId: InvariantId; finding: SignalFinding }
  | { kind: 'schema_error'; invariantId: InvariantId; issues: string[] };

export type InvariantSource = 'postgres' | 'axiom';

type InvariantEvidence = { failCount: number; okCount: number; distinctActors: number };

type InvariantDefinition<Row> = {
  id: InvariantId;
  surface: Surface;
  mechanism: string;
  failure: string;
  description: string;
  source: InvariantSource;
  /**
   * Bounded lookback for usage-table specs, in minutes. The number is baked
   * into the constant SQL below at module load (no runtime input reaches the
   * query), and findings report it as `windowMinutes`.
   */
  lookbackMinutes?: number;
  /** Read-only spec. Postgres: a single SELECT. Axiom: an APL template. */
  query: string;
  rowSchema: z.ZodType<Row>;
  isViolating: (row: Row, nowMs: number) => boolean;
  /**
   * Evidence counts for aggregate specs, whose rows already hold counts.
   * Row specs omit it: violations count fails, the rest count ok.
   */
  evidence?: (rows: readonly Row[], violations: readonly Row[]) => InvariantEvidence;
};

/** One day, the trailing window of the usage-rollup spec. */
const USAGE_LOOKBACK_MINUTES = 1440;

function defineInvariant<Row>(definition: InvariantDefinition<Row>): InvariantDefinition<Row> {
  return definition;
}

export const INVARIANTS: {
  byok_covered_model_billed_managed: InvariantDefinition<ByokBillingRow>;
  live_session_null_last_activity: InvariantDefinition<LiveSessionRow>;
  uts_outbox_dead_rows: InvariantDefinition<OutboxRow>;
  stuck_job_zero_completions: InvariantDefinition<JobRow>;
} = {
  byok_covered_model_billed_managed: defineInvariant({
    id: 'byok_covered_model_billed_managed',
    surface: 'gateway',
    mechanism: 'invariant:byok_covered_model_billed_managed',
    failure: 'byok_covered_model_silently_billed_against_managed_credit',
    description:
      'A personal account with Kilo-credits fallback off whose requested model was served from its own BYOK credential in the prior week must not silently bill managed credit for that model; the errored connection must fail closed instead.',
    source: 'postgres',
    lookbackMinutes: USAGE_LOOKBACK_MINUTES,
    // Wrongly billed rows carry `is_user_byok` false — the failed connection
    // made the request look managed — so the check is the transition itself:
    // managed-billed personal usage (fallback off) for a (user, requested
    // model) pair that BYOK served earlier in the week. It reads the
    // `usage_hourly` rollup, keyed by `user_numeric_id` like its
    // `(user_numeric_id, hour)` index, and aggregates in SQL: one row of
    // counts comes back, no request or user identifier leaves the database.
    // Organization usage is out of scope here: the replica role cannot read
    // the organization fallback setting, and without it legitimate
    // fallback-on spend is indistinguishable from the failure.
    query: [
      'SELECT',
      '  COALESCE(sum(r.cost_microdollars) FILTER (WHERE r.transitioned), 0)::bigint AS "transitionedCostMicrousd",',
      '  COALESCE(sum(r.request_count) FILTER (WHERE r.transitioned), 0)::bigint AS "transitionedRequests",',
      '  count(DISTINCT r.user_numeric_id) FILTER (WHERE r.transitioned) AS "transitionedUsers",',
      '  COALESCE(sum(r.request_count), 0)::bigint AS "checkedRequests"',
      'FROM (',
      '  SELECT h.user_numeric_id, h.cost_microdollars, h.request_count,',
      '    EXISTS (',
      '      SELECT 1 FROM "usage_hourly" p',
      '      WHERE p.user_numeric_id = h.user_numeric_id AND p.requested_model_id = h.requested_model_id',
      '        AND p.is_user_byok IS TRUE',
      `        AND p.hour >= now() - interval '8 days' AND p.hour < now() - interval '${USAGE_LOOKBACK_MINUTES} minutes'`,
      '    ) AS transitioned',
      '  FROM "usage_hourly" h',
      '  JOIN "kilocode_users" ku ON ku.user_numeric_id = h.user_numeric_id',
      `  WHERE h.hour >= now() - interval '${USAGE_LOOKBACK_MINUTES} minutes'`,
      '    AND h.is_user_byok IS FALSE AND h.cost_microdollars > 0',
      '    AND h.organization_numeric_id IS NULL AND h.user_numeric_id IS NOT NULL',
      '    AND ku.byok_kilo_credits_fallback IS FALSE',
      ') r',
    ].join('\n'),
    rowSchema: ByokBillingRowSchema,
    isViolating: row => row.transitionedCostMicrousd >= BYOK_TRANSITION_ALERT_COST_MICROUSD,
    evidence: rows => {
      const row = rows[0] ?? {
        transitionedCostMicrousd: 0,
        transitionedRequests: 0,
        transitionedUsers: 0,
        checkedRequests: 0,
      };
      return {
        failCount: row.transitionedRequests,
        okCount: Math.max(0, row.checkedRequests - row.transitionedRequests),
        distinctActors: row.transitionedUsers,
      };
    },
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
    // deleted). The WHERE mirrors the readiness-blocking partial index
    // exactly, plus being dead: retired organization/membership streams and
    // credential-recovery rows are expected dead rows, not delivery failures.
    query: [
      'SELECT o.operation_id::text AS "outboxId",',
      "  CASE WHEN o.dead_reason IS NOT NULL THEN 'dead' ELSE 'pending' END AS \"status\",",
      '  o.attempts AS "attempts",',
      '  o.dead_reason AS "deadReason"',
      'FROM "web_uts_authority"."uts_web_authority_outbox" o',
      'WHERE o.dead_reason IS NOT NULL',
      "  AND o.dead_reason IS DISTINCT FROM 'credential_recovery_required'",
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
    // The `scheduled_job.completed` v1 contract
    // (`packages/worker-utils/src/scheduled-job-observability.ts`) is a JSON
    // log line: in the `vercel` dataset its fields live inside the `message`
    // text, not in dataset columns, so they are parsed out of the message
    // JSON after a cheap `message has` prefilter. The contract emits
    // completion events only, so cadence is derived from successful
    // completions themselves. {start} must cover several expected intervals
    // or slow jobs never establish a baseline: the runner looks back 7 days
    // and requires at least 5 completions, which establishes cadence for
    // jobs running at least daily while retired one-off jobs never qualify.
    // {recentStart} bounds the recent window (2 hours in the runner).
    query: [
      "['{dataset}']",
      '| where _time between (datetime({start}) .. datetime({end}))',
      "  and ['vercel.environment'] == 'production'",
      "  and message has 'scheduled_job.completed'",
      '| extend jobEvent = parse_json(message)',
      '| extend eventName = tostring(jobEvent.event_name), eventVersion = toint(jobEvent.event_version), outcome = tostring(jobEvent.outcome), parsedJobName = tostring(jobEvent.job_name)',
      "| where eventName == 'scheduled_job.completed' and eventVersion == 1",
      "  and outcome == 'succeeded' and isnotempty(parsedJobName)",
      '| summarize',
      "    lastCompletedMs=tolong(datetime_diff('millisecond', todatetime(max(_time)), datetime(1970-01-01))),",
      "    firstCompletedMs=tolong(datetime_diff('millisecond', todatetime(min(_time)), datetime(1970-01-01))),",
      '    baselineCompletions=count(),',
      '    completionsInWindow=countif(_time >= datetime({recentStart}))',
      '  by jobName=parsedJobName',
      '| where baselineCompletions >= 5 and completionsInWindow == 0',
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

/** The episode fingerprint one invariant's findings carry, available or not. */
export function invariantFingerprint(invariantId: InvariantId): string {
  const definition = INVARIANTS[invariantId];
  return computeSignalFingerprint({
    surface: definition.surface,
    mechanism: definition.mechanism,
    failure: definition.failure,
  });
}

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
  const evidence = definition.evidence?.(parsed.data, violations) ?? {
    failCount: violations.length,
    okCount: parsed.data.length - violations.length,
    distinctActors: 0,
  };
  return {
    kind: 'violation',
    invariantId: definition.id,
    finding: {
      detectorId: 'invariant',
      signalClass: 'E',
      fingerprint: invariantFingerprint(definition.id),
      surface: definition.surface,
      severity: 'ticket',
      mechanism: definition.mechanism,
      failure: definition.failure,
      evidence: {
        distinctActors: evidence.distinctActors,
        okCount: evidence.okCount,
        failCount: evidence.failCount,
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
    case 'byok_covered_model_billed_managed':
      return evaluateDefinition(
        INVARIANTS.byok_covered_model_billed_managed,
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
