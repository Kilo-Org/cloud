import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

/**
 * Canonical analysis lifecycle contract shared by the web app and the
 * security-analysis worker. `security_findings.analysis_status` is the source
 * of truth for a started analysis; `security_analysis_queue.queue_status`
 * carries scheduler states (`queued`) and is otherwise a deterministic
 * projection of the lifecycle state.
 */
export const SECURITY_ANALYSIS_LIFECYCLE_STATUSES = [
  'pending',
  'running',
  'completed',
  'failed',
] as const;

export const SecurityAnalysisLifecycleStatusSchema = z.enum(SECURITY_ANALYSIS_LIFECYCLE_STATUSES);
export type SecurityAnalysisLifecycleStatus = z.infer<typeof SecurityAnalysisLifecycleStatusSchema>;

export const SECURITY_ANALYSIS_QUEUE_STATUSES = [
  'queued',
  'pending',
  'running',
  'completed',
  'failed',
] as const;

export const SecurityAnalysisQueueStatusSchema = z.enum(SECURITY_ANALYSIS_QUEUE_STATUSES);
export type SecurityAnalysisQueueStatus = z.infer<typeof SecurityAnalysisQueueStatusSchema>;

export const AutoAnalysisFailureCodeSchema = z.enum([
  'NETWORK_TIMEOUT',
  'UPSTREAM_5XX',
  'TEMP_TOKEN_FAILURE',
  'START_CALL_AMBIGUOUS',
  'REQUEUE_TEMPORARY_PRECONDITION',
  'ACTOR_RESOLUTION_FAILED',
  'GITHUB_TOKEN_UNAVAILABLE',
  'INVALID_CONFIG',
  'MISSING_OWNERSHIP',
  'PERMISSION_DENIED_PERMANENT',
  'UNSUPPORTED_SEVERITY',
  'INSUFFICIENT_CREDITS',
  'STATE_GUARD_REJECTED',
  'SKIPPED_ALREADY_IN_PROGRESS',
  'SKIPPED_NO_LONGER_ELIGIBLE',
  'REOPEN_LOOP_GUARD',
  'RUN_LOST',
]);
export type AutoAnalysisFailureCode = z.infer<typeof AutoAnalysisFailureCodeSchema>;

export function isActiveSecurityAnalysisLifecycle(
  status: string | null | undefined
): status is 'pending' | 'running' {
  return status === 'pending' || status === 'running';
}

export function isTerminalSecurityAnalysisLifecycle(
  status: string | null | undefined
): status is 'completed' | 'failed' {
  return status === 'completed' || status === 'failed';
}

/**
 * Failure codes recorded when a queue row is settled before any analysis
 * lifecycle started. These transitions must never project onto the canonical
 * finding lifecycle: another analysis may own the finding's active state.
 */
export const SECURITY_ANALYSIS_PRE_START_SKIP_FAILURE_CODES = [
  'SKIPPED_ALREADY_IN_PROGRESS',
  'SKIPPED_NO_LONGER_ELIGIBLE',
  'REOPEN_LOOP_GUARD',
] as const;
export type SecurityAnalysisPreStartSkipFailureCode =
  (typeof SECURITY_ANALYSIS_PRE_START_SKIP_FAILURE_CODES)[number];

export function isSecurityAnalysisPreStartSkipFailureCode(
  value: string | null | undefined
): value is SecurityAnalysisPreStartSkipFailureCode {
  return (
    value === 'SKIPPED_ALREADY_IN_PROGRESS' ||
    value === 'SKIPPED_NO_LONGER_ELIGIBLE' ||
    value === 'REOPEN_LOOP_GUARD'
  );
}

/**
 * SQL guard that keeps pre-start skip settlements from updating the canonical
 * finding lifecycle. Null failure codes and ordinary lifecycle transitions
 * pass through.
 */
export function securityAnalysisPreStartSkipGuardSql(failureCode: SQL): SQL {
  const normalized = sql`(${failureCode})::text`;
  const skipCodes = sql.join(
    SECURITY_ANALYSIS_PRE_START_SKIP_FAILURE_CODES.map(code => sql`${code}`),
    sql`, `
  );
  return sql`(${normalized} IS NULL OR ${normalized} NOT IN (${skipCodes}))`;
}

/** Project a started lifecycle state onto the queue scheduler column. */
export function queueStatusForSecurityAnalysisLifecycle(
  status: SecurityAnalysisLifecycleStatus | null | undefined
): SecurityAnalysisQueueStatus | null {
  switch (status) {
    case 'pending':
    case 'running':
    case 'completed':
    case 'failed':
      return status;
    default:
      return null;
  }
}

/** Normalize the text queue column to the states the scheduler uses. */
export function normalizeSecurityAnalysisQueueStatus(value: string): SecurityAnalysisQueueStatus {
  return value === 'queued' ||
    value === 'pending' ||
    value === 'running' ||
    value === 'completed' ||
    value === 'failed'
    ? value
    : 'pending';
}

export const securityAnalysisNotSupersededGuardSql = sql`(ignored_reason IS NULL OR ignored_reason NOT LIKE 'superseded:%')`;

/**
 * Columns to project a queue transition onto the canonical finding lifecycle.
 * Callers guard the UPDATE with `analysis_status IN ('pending', 'running')` so
 * pre-start transitions (finding status NULL) never force a terminal state.
 */
export function securityAnalysisFindingProjectionFromQueueSql(params: {
  queueStatus: SQL;
  errorMessage: SQL;
}): SQL {
  const queueStatus = sql`(${params.queueStatus})::text`;
  const errorMessage = sql`(${params.errorMessage})::text`;
  return sql`
    analysis_status = CASE ${queueStatus}
      WHEN 'queued' THEN NULL
      WHEN 'pending' THEN 'pending'
      WHEN 'running' THEN 'running'
      WHEN 'completed' THEN 'completed'
      WHEN 'failed' THEN 'failed'
      ELSE analysis_status
    END,
    analysis_error = CASE
      WHEN ${queueStatus} = 'failed' THEN ${errorMessage}
      WHEN ${queueStatus} IN ('queued', 'pending', 'running', 'completed') THEN NULL
      ELSE analysis_error
    END,
    analysis_completed_at = CASE
      WHEN ${queueStatus} IN ('completed', 'failed') THEN now()
      WHEN ${queueStatus} IN ('queued', 'pending', 'running') THEN NULL
      ELSE analysis_completed_at
    END,
    updated_at = now()
  `;
}

/**
 * Project a canonical finding lifecycle status onto the queue row. Used by
 * reconciliation stale-row recovery and lifecycle-aware queue readers.
 */
export function securityAnalysisQueueProjectionFromLifecycleSql(params: {
  lifecycleStatus: SQL;
}): SQL {
  const status = sql`(${params.lifecycleStatus})::text`;
  return sql`
    queue_status = CASE
      WHEN ${status} IN ('pending', 'running', 'completed', 'failed') THEN ${status}
      ELSE queue_status
    END,
    failure_code = CASE
      WHEN ${status} = 'completed' THEN NULL
      ELSE failure_code
    END,
    last_error_redacted = CASE
      WHEN ${status} = 'completed' THEN NULL
      ELSE last_error_redacted
    END,
    updated_at = now()
  `;
}
