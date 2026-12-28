import { z } from 'zod';

/**
 * The classification of a Cloud Agent session's latest run. This is the single
 * source of truth shared by the SQL read models, manifest reads, session
 * API rows, and UI status derivation.
 */
export const LATEST_RUN_FAILURE_KINDS = ['failed', 'system_interrupted'] as const;

export type LatestRunFailureKind = (typeof LATEST_RUN_FAILURE_KINDS)[number];

export const latestRunFailureKindSchema = z.enum(LATEST_RUN_FAILURE_KINDS);

/** Interrupted-run failure codes that represent a system-side stop rather than a user stop. */
export const SYSTEM_INTERRUPT_FAILURE_CODES = ['system_interrupt', 'container_shutdown'] as const;

export type SystemInterruptFailureCode = (typeof SYSTEM_INTERRUPT_FAILURE_CODES)[number];

/** Classify one session run row into the public latest-run failure kind. */
export function classifyLatestRunFailureKind(
  status: string | null | undefined,
  failureCode: string | null | undefined
): LatestRunFailureKind | null {
  if (status === 'failed') return 'failed';
  if (
    status === 'interrupted' &&
    failureCode != null &&
    (SYSTEM_INTERRUPT_FAILURE_CODES as readonly string[]).includes(failureCode)
  ) {
    return 'system_interrupted';
  }
  return null;
}

/** Whether a derived session status represents a failed or system-interrupted latest run. */
export function isLatestRunFailureStatus(
  status: string | null | undefined
): status is LatestRunFailureKind {
  return status === 'failed' || status === 'system_interrupted';
}

/**
 * Build the SQL `CASE` expression that applies the shared classification to
 * two trusted column references (for example `run.status` and
 * `run.failure_code`). The column references must come from internal queries,
 * never from user input.
 */
export function latestRunFailureKindSqlCase(
  statusColumn: string,
  failureCodeColumn: string
): string {
  const codes = SYSTEM_INTERRUPT_FAILURE_CODES.map(code => `'${code}'`).join(', ');
  return `CASE WHEN ${statusColumn} = 'failed' THEN 'failed' WHEN ${statusColumn} = 'interrupted' AND ${failureCodeColumn} IN (${codes}) THEN 'system_interrupted' ELSE NULL END`;
}
