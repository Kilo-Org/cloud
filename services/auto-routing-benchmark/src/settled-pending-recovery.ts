/**
 * Shared definitions for a settled run's durable pending output: how long recovery may hold
 * a generation open, whether a pending payload can ever be graded, and the one predicate
 * that decides whether live output keeps a generation open. Kept out of both the scheduler
 * and the paid case store so either can use it without an import cycle.
 */

/** How long a settled run's durable pending output may take to grade before its generation
 * is treated as orphaned (matches the stale-run window). */
export const SETTLED_PENDING_RECOVERY_WINDOW_MS = 6 * 60 * 60 * 1000;

/** The oldest start a settled run's generation may carry and still be recoverable. */
export function settledPendingRecoveryCutoffIso(now: number): string {
  return new Date(now - SETTLED_PENDING_RECOVERY_WINDOW_MS).toISOString();
}

/**
 * The payload condition under which recovery can ever grade a pending decider output. A
 * result naming an exact unavailable model is skipped without being deleted (only a
 * catalog-load failure stays recoverable), so counting it as live work would defer a paid
 * close forever. One definition, shared by the recovery scan and the terminal paid close.
 */
export function recoverablePendingOutputPayloadSql(alias: string): string {
  return `(
    json_extract(${alias}.payload, '$.result.unavailableModelId') IS NULL
    OR (
      json_extract(${alias}.payload, '$.result.inferenceAttempted') IS NOT 1
      AND lower(json_extract(${alias}.payload, '$.result.stderrTail'))
        LIKE '%failed to load%model catalog%'
    )
  )`;
}

/**
 * The one "live recoverable pending output keeps a generation open" condition: the current
 * engine, either inside the recovery window or under an already-granted grading lease, and
 * a gradeable payload. Callers nest it in a query that joins `pending_decider_outputs`.
 */
export function livePendingRecoveryCondition(input: {
  caseRunAlias: string;
  pendingAlias: string;
  engineParam: string;
  cutoffParam: string;
  nowParam: string;
}): string {
  const { caseRunAlias, pendingAlias, engineParam, cutoffParam, nowParam } = input;
  return `${caseRunAlias}.engine_identity = ${engineParam}
        AND (COALESCE(${caseRunAlias}.started_at, ${caseRunAlias}.updated_at) > ${cutoffParam}
          OR (${pendingAlias}.grading_token IS NOT NULL
            AND ${pendingAlias}.grading_lease_until > ${nowParam}))
        AND ${recoverablePendingOutputPayloadSql(pendingAlias)}`;
}
