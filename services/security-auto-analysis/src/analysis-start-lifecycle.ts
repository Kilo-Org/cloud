import type { WorkerDb } from '@kilocode/db/client';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import {
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditWriterDb,
} from '@kilocode/worker-utils/security-finding-audit';
import { sql, type SQL } from 'drizzle-orm';
import type { AutoAnalysisFailureCode, SecurityFindingAnalysis } from './types.js';

export type AnalysisStartLifecycleClaim =
  | {
      source: 'manual';
      findingId: string;
      claimToken: string;
    }
  | {
      source: 'scheduled';
      findingId: string;
      queueRowId: string;
      claimToken: string;
    };

export type AnalysisStartLifecycleOutcome =
  | {
      type: 'triage-only-completed';
      analysis: SecurityFindingAnalysis;
    }
  | {
      type: 'sandbox-running';
      cloudAgentSessionId: string;
      kiloSessionId: string;
    }
  | {
      type: 'start-failed';
      errorMessage: string;
      queueStatus: 'queued' | 'failed';
      failureCode: AutoAnalysisFailureCode;
      incrementAttempt: boolean;
      nextRetryAt: string | null;
    };

export type AnalysisCallbackLifecycleOutcome =
  | {
      type: 'completed';
      analysis: SecurityFindingAnalysis;
    }
  | {
      type: 'failed';
      errorMessage: string;
      failureCode: AutoAnalysisFailureCode;
    }
  | {
      type: 'superseded';
    }
  | {
      type: 'already-terminal';
      findingStatus: 'completed' | 'failed';
      failureCode: AutoAnalysisFailureCode | null;
      errorMessage: string | null;
    };

type AnalysisQueueStatus = 'queued' | 'pending' | 'running' | 'completed' | 'failed';

/** The database column is text; normalize it to the states the queue actually uses. */
function analysisQueueStatus(value: string): AnalysisQueueStatus {
  return value === 'queued' ||
    value === 'pending' ||
    value === 'running' ||
    value === 'completed' ||
    value === 'failed'
    ? value
    : 'pending';
}

type TerminalAnalysisAuditOutcome =
  | { type: 'completed'; analysis: SecurityFindingAnalysis }
  | { type: 'failed'; failureCode: AutoAnalysisFailureCode };

/**
 * Columns needed to build the terminal audit event and its finding snapshot.
 * The analysis and raw_data JSONB payloads are written but never read back.
 */
type TerminalAuditFinding = {
  id: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  repo_full_name: string;
  source: string;
  source_id: string;
  title: string;
  severity: string;
  status: string;
  package_name: string | null;
  package_ecosystem: string | null;
  manifest_path: string | null;
  patched_version: string | null;
  ghsa_id: string | null;
  cve_id: string | null;
  cwe_ids: string[] | null;
  cvss_score: string | null;
  dependabot_html_url: string | null;
  first_detected_at: string;
  fixed_at: string | null;
  sla_due_at: string | null;
  session_id: string | null;
  analysis_completed_at: string | null;
};

const terminalAuditFindingColumns = sql`
  id,
  owned_by_user_id,
  owned_by_organization_id,
  repo_full_name,
  source,
  source_id,
  title,
  severity,
  status,
  package_name,
  package_ecosystem,
  manifest_path,
  patched_version,
  ghsa_id,
  cve_id,
  cwe_ids,
  cvss_score,
  dependabot_html_url,
  first_detected_at::text AS first_detected_at,
  fixed_at::text AS fixed_at,
  sla_due_at::text AS sla_due_at,
  session_id,
  analysis_completed_at::text AS analysis_completed_at
`;

const ignoredReasonGuard = sql`(ignored_reason IS NULL OR ignored_reason NOT LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN})`;

/**
 * Projects `security_findings.analysis_status` from a canonical queue transition. Pending
 * reservations are cleared to NULL when their queue claim is requeued, skipped, or aborted
 * before launch; already-active runs are left untouched unless the transition is starting them.
 */
export function projectedFindingAnalysisStatus(
  targetQueueStatus: 'queued' | 'running' | 'completed' | 'failed',
  options: { preserveActiveAnalysisRun?: boolean } = {}
): SQL {
  if (options.preserveActiveAnalysisRun) return sql`analysis_status`;
  if (targetQueueStatus === 'running') {
    return sql`CASE
      WHEN analysis_status IS NULL OR analysis_status IN ('pending', 'running') THEN 'running'
      ELSE analysis_status
    END`;
  }
  return sql`CASE WHEN analysis_status = 'pending' THEN NULL ELSE analysis_status END`;
}

/**
 * Applies a fenced pending-claim queue transition and projects the matching finding read-model
 * state in the same statement. The queue row is updated (and locked) before its finding row.
 * A `pending` finding projection is only cleared when this queue claim owns it
 * (`analysis->>'resultReadAttempt'` matches that row's claim token hash), so settling one claim
 * cannot erase a concurrent admission's reservation.
 */
export async function transitionPendingAnalysisClaim(
  db: WorkerDb,
  params: {
    queueWhere: SQL;
    queueSet: SQL;
    targetQueueStatus: 'queued' | 'running' | 'completed' | 'failed';
    preserveActiveAnalysisRun?: boolean;
  }
): Promise<Array<{ attempt_count: number; finding_id: string }>> {
  const projected = projectedFindingAnalysisStatus(params.targetQueueStatus, {
    preserveActiveAnalysisRun: params.preserveActiveAnalysisRun,
  });
  const clearsPending = !params.preserveActiveAnalysisRun && params.targetQueueStatus !== 'running';
  const findingGuard = clearsPending
    ? sql`(analysis_status IS DISTINCT FROM 'pending'
        OR EXISTS (
          SELECT 1
          FROM queue_lock AS pending_claim
          WHERE pending_claim.finding_id = security_findings.id
            AND pending_claim.claim_token IS NOT NULL
            AND analysis->>'resultReadAttempt' = encode(
              sha256(convert_to(pending_claim.claim_token, 'UTF8')),
              'hex'
            )
        ))`
    : sql`true`;
  const result = await db.execute<{ attempt_count: number; finding_id: string }>(sql`
    WITH queue_lock AS MATERIALIZED (
      SELECT id, finding_id, attempt_count, claim_token
      FROM security_analysis_queue
      WHERE ${params.queueWhere}
      FOR UPDATE
    ),
    queue_update AS (
      UPDATE security_analysis_queue
      SET ${params.queueSet},
          updated_at = now()
      WHERE id IN (SELECT id FROM queue_lock)
      RETURNING id, finding_id, attempt_count
    ),
    finding_update AS (
      UPDATE security_findings
      SET analysis_status = ${projected},
          updated_at = now()
      WHERE id IN (SELECT finding_id FROM queue_update)
        AND ${findingGuard}
      RETURNING id
    )
    SELECT attempt_count, finding_id
    FROM queue_update
  `);
  return result.rows;
}

/**
 * Settles a superseded active attempt as an eligibility skip and clears the projected finding
 * status in one statement, locking the queue row before the finding row.
 */
export async function settleSupersededAnalysisAttempt(
  db: WorkerDb,
  params: {
    findingId: string;
    claimToken: string;
    requireSupersededReason?: boolean;
  }
): Promise<{ updated: boolean }> {
  const supersededReason = sql`ignored_reason LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN}`;
  const activeSupersededFinding = sql`${supersededReason}
    AND analysis_status IN ('pending', 'running')`;
  const queueGuard = params.requireSupersededReason
    ? sql`EXISTS (
        SELECT 1
        FROM security_findings
        WHERE id = ${params.findingId}::uuid
          AND ${activeSupersededFinding}
      )`
    : sql`true`;
  const findingGuard = params.requireSupersededReason ? activeSupersededFinding : sql`true`;
  const result = await db.execute<{ updated_count: number }>(sql`
    WITH queue_update AS (
      UPDATE security_analysis_queue
      SET queue_status = 'completed',
          failure_code = 'SKIPPED_NO_LONGER_ELIGIBLE',
          last_error_redacted = NULL,
          updated_at = now()
      WHERE finding_id = ${params.findingId}::uuid
        AND claim_token = ${params.claimToken}
        AND queue_status IN ('pending', 'running')
        AND ${queueGuard}
      RETURNING id, finding_id
    ),
    finding_update AS (
      UPDATE security_findings
      SET analysis_status = NULL,
          updated_at = now()
      WHERE id IN (SELECT finding_id FROM queue_update)
        AND ${findingGuard}
      RETURNING id
    )
    SELECT (SELECT count(*)::int FROM queue_update) AS updated_count
  `);
  return { updated: (result.rows[0]?.updated_count ?? 0) > 0 };
}

async function insertTerminalAnalysisAuditEvent(
  db: SecurityFindingAuditWriterDb,
  params: {
    previousAnalysisStatus: string | null;
    finding: TerminalAuditFinding;
    attemptToken: string;
    outcome: TerminalAnalysisAuditOutcome;
  }
): Promise<void> {
  const { finding, outcome } = params;
  const occurredAt = finding.analysis_completed_at;
  if (!occurredAt) throw new Error('Terminal Security Finding analysis has no completion time');

  const action =
    outcome.type === 'completed'
      ? SecurityAuditLogAction.FindingAnalysisCompleted
      : SecurityAuditLogAction.FindingAnalysisFailed;
  const analysis = outcome.type === 'completed' ? outcome.analysis : null;
  const modelSlug =
    analysis?.analysisModel ??
    analysis?.modelUsed ??
    analysis?.sandboxAnalysis?.modelUsed ??
    analysis?.triageModel;
  const sandboxAnalysis = analysis?.sandboxAnalysis;
  const suggestedAction = sandboxAnalysis?.suggestedAction ?? analysis?.triage?.suggestedAction;

  await insertSecurityFindingAuditEvent(db, {
    owner: toSecurityFindingAuditOwner(finding),
    finding,
    actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
    action,
    occurredAt,
    eventKey: deriveSecurityFindingAuditEventKey([
      securityFindingAuditOwnerKeyPart(finding),
      finding.id,
      action,
      params.attemptToken,
    ]),
    sourceContext: SecurityFindingAuditSourceContext.AnalysisWorker,
    beforeState: { analysis_status: params.previousAnalysisStatus ?? 'unknown' },
    afterState:
      outcome.type === 'completed'
        ? {
            analysis_status: 'completed',
            ...(suggestedAction ? { suggested_action: suggestedAction } : {}),
            ...(!sandboxAnalysis && analysis?.triage?.confidence
              ? { confidence: analysis.triage.confidence }
              : {}),
            ...(sandboxAnalysis?.extractionStatus
              ? { structured_extraction_status: sandboxAnalysis.extractionStatus }
              : {}),
            ...(sandboxAnalysis?.isExploitable !== undefined &&
            sandboxAnalysis.extractionStatus !== 'failed'
              ? { is_exploitable: sandboxAnalysis.isExploitable }
              : {}),
          }
        : { analysis_status: 'failed' },
    metadata:
      outcome.type === 'completed'
        ? {
            ...(analysis?.correlationId ? { correlation_id: analysis.correlationId } : {}),
            ...(modelSlug ? { model_slug: modelSlug } : {}),
            ...(analysis?.triageModel ? { triage_model_slug: analysis.triageModel } : {}),
            ...(analysis?.analysisModel ? { analysis_model_slug: analysis.analysisModel } : {}),
            ...(analysis?.triage?.needsSandboxAnalysis !== undefined
              ? { needs_sandbox_analysis: analysis.triage.needsSandboxAnalysis }
              : {}),
          }
        : { failure_code: outcome.failureCode },
  });
}

export async function transitionAnalysisCallbackLifecycle(
  db: WorkerDb,
  params: {
    findingId: string;
    attemptToken: string;
    outcome: AnalysisCallbackLifecycleOutcome;
  }
): Promise<{
  status: 'completed' | 'failed' | 'superseded' | 'already-terminal' | 'stale-attempt';
}> {
  if (params.outcome.type === 'already-terminal') {
    const failureCode =
      params.outcome.findingStatus === 'completed' ? null : params.outcome.failureCode;
    const errorMessage =
      params.outcome.findingStatus === 'completed' ? null : params.outcome.errorMessage;
    const result = await db.execute<{ id: string }>(sql`
      UPDATE security_analysis_queue
      SET queue_status = ${params.outcome.findingStatus},
          failure_code = ${failureCode},
          last_error_redacted = ${errorMessage},
          updated_at = now()
      WHERE finding_id = ${params.findingId}::uuid
        AND claim_token = ${params.attemptToken}
        AND queue_status IN ('pending', 'running')
      RETURNING id
    `);
    return result.rows.length > 0 ? { status: 'already-terminal' } : { status: 'stale-attempt' };
  }

  if (params.outcome.type === 'superseded') {
    const result = await settleSupersededAnalysisAttempt(db, {
      findingId: params.findingId,
      claimToken: params.attemptToken,
      requireSupersededReason: false,
    });
    return result.updated ? { status: 'superseded' } : { status: 'stale-attempt' };
  }

  const outcome = params.outcome;
  return db.transaction(async tx => {
    const findingSet =
      outcome.type === 'completed'
        ? sql`
            analysis_status = 'completed',
            analysis = ${JSON.stringify(outcome.analysis)}::jsonb,
            analysis_error = NULL,
            analysis_completed_at = now(),
            updated_at = now()
          `
        : sql`
            analysis_status = 'failed',
            analysis_error = ${outcome.errorMessage},
            analysis_completed_at = now(),
            updated_at = now()
          `;
    const queueStatus = outcome.type === 'completed' ? 'completed' : 'failed';
    const queueFailureCode = outcome.type === 'completed' ? null : outcome.failureCode;
    const queueErrorMessage = outcome.type === 'completed' ? null : outcome.errorMessage;

    const result = await tx.execute<
      TerminalAuditFinding & {
        active_count: number;
        eligible_count: number;
        previous_analysis_status: string | null;
      }
    >(sql`
      WITH active_queue AS MATERIALIZED (
        SELECT id, queue_status
        FROM security_analysis_queue
        WHERE finding_id = ${params.findingId}::uuid
          AND claim_token = ${params.attemptToken}
          AND queue_status IN ('pending', 'running')
        FOR UPDATE
      ),
      eligible_update AS (
        UPDATE security_findings
        SET ${findingSet}
        WHERE id = ${params.findingId}::uuid
          AND EXISTS (SELECT 1 FROM active_queue)
          AND ${ignoredReasonGuard}
        RETURNING ${terminalAuditFindingColumns}
      ),
      superseded_clear AS (
        UPDATE security_findings
        SET analysis_status = NULL,
            updated_at = now()
        WHERE id = ${params.findingId}::uuid
          AND EXISTS (SELECT 1 FROM active_queue)
          AND NOT EXISTS (SELECT 1 FROM eligible_update)
        RETURNING id
      ),
      queue_update AS (
        UPDATE security_analysis_queue
        SET queue_status = CASE
              WHEN EXISTS (SELECT 1 FROM eligible_update) THEN ${queueStatus}::text
              ELSE 'completed'
            END,
            failure_code = CASE
              WHEN EXISTS (SELECT 1 FROM eligible_update) THEN ${queueFailureCode}::text
              ELSE 'SKIPPED_NO_LONGER_ELIGIBLE'
            END,
            last_error_redacted = CASE
              WHEN EXISTS (SELECT 1 FROM eligible_update) THEN ${queueErrorMessage}::text
              ELSE NULL
            END,
            updated_at = now()
        WHERE id IN (SELECT id FROM active_queue)
        RETURNING id
      )
      SELECT
        (SELECT count(*)::int FROM active_queue) AS active_count,
        (SELECT count(*)::int FROM eligible_update) AS eligible_count,
        (SELECT queue_status FROM active_queue) AS previous_analysis_status,
        ef.*
      FROM (SELECT 1) AS anchor
      LEFT JOIN eligible_update ef ON true
    `);

    const row = result.rows[0];
    if (!row || row.active_count === 0) {
      return { status: 'stale-attempt' as const };
    }
    if (row.eligible_count === 0) {
      return { status: 'superseded' as const };
    }

    await insertTerminalAnalysisAuditEvent(tx, {
      previousAnalysisStatus: row.previous_analysis_status,
      finding: row,
      attemptToken: params.attemptToken,
      outcome:
        outcome.type === 'completed'
          ? outcome
          : { type: 'failed', failureCode: outcome.failureCode },
    });

    return { status: outcome.type };
  });
}

export async function transitionAnalysisStartLifecycle(
  db: WorkerDb,
  params: {
    claim: AnalysisStartLifecycleClaim;
    outcome: AnalysisStartLifecycleOutcome;
  }
): Promise<{
  transitioned: boolean;
  /** Row state before the fenced write; absent when the guard rejected the transition. */
  fromState?: 'queued' | 'pending' | 'running' | 'completed' | 'failed' | null;
  /** Persisted attempt count after the write; absent when rejected. */
  attemptCount?: number | null;
}> {
  const { claim, outcome } = params;
  const isStartFailed = outcome.type === 'start-failed';
  const isTerminal =
    outcome.type === 'triage-only-completed' || (isStartFailed && outcome.queueStatus === 'failed');

  const claimGuard =
    claim.source === 'scheduled'
      ? sql`id = ${claim.queueRowId}::uuid`
      : sql`finding_id = ${claim.findingId}::uuid`;
  const statusGuard = isStartFailed
    ? sql`queue_status IN ('pending', 'running')`
    : sql`queue_status = 'pending'`;
  const transitionGuard = sql`${claimGuard}
    AND claim_token = ${claim.claimToken}
    AND ${statusGuard}`;

  const clearClaim = isStartFailed && outcome.queueStatus === 'queued';
  const attemptCountSet = shouldIncrementAttempt(claim, outcome)
    ? sql`attempt_count + 1`
    : sql`attempt_count`;
  const queueSet = sql`
    queue_status = ${queueStatusForOutcome(outcome)},
    attempt_count = ${attemptCountSet},
    failure_code = ${isStartFailed ? outcome.failureCode : null},
    last_error_redacted = ${isStartFailed ? outcome.errorMessage : null},
    next_retry_at = ${isStartFailed ? outcome.nextRetryAt : null}::timestamptz,
    ${
      clearClaim
        ? sql`claimed_at = NULL,
            claimed_by_job_id = NULL,
            claim_token = NULL`
        : sql`claimed_at = claimed_at,
            claimed_by_job_id = claimed_by_job_id,
            claim_token = claim_token`
    },
    updated_at = now()
  `;
  const findingSet = startFindingSet(outcome);

  if (!isTerminal) {
    const result = await db.execute<{
      from_state: string | null;
      attempt_count: number | null;
      updated_count: number;
    }>(sql`
      WITH queue_lock AS MATERIALIZED (
        SELECT id, queue_status, attempt_count
        FROM security_analysis_queue
        WHERE ${transitionGuard}
        FOR UPDATE
      ),
      finding_update AS (
        UPDATE security_findings
        SET ${findingSet}
        WHERE id = ${claim.findingId}::uuid
          AND EXISTS (SELECT 1 FROM queue_lock)
          AND ${ignoredReasonGuard}
        RETURNING id
      ),
      queue_update AS (
        UPDATE security_analysis_queue
        SET ${queueSet}
        WHERE id IN (SELECT id FROM queue_lock)
          AND EXISTS (SELECT 1 FROM finding_update)
        RETURNING attempt_count
      )
      SELECT
        (SELECT queue_status FROM queue_lock) AS from_state,
        (SELECT attempt_count FROM queue_update) AS attempt_count,
        (SELECT count(*)::int FROM queue_update) AS updated_count
    `);

    const row = result.rows[0];
    if (!row || row.updated_count === 0 || row.from_state === null) {
      return { transitioned: false };
    }
    return {
      transitioned: true,
      fromState: analysisQueueStatus(row.from_state),
      attemptCount: row.attempt_count ?? null,
    };
  }

  return db.transaction(async tx => {
    const result = await tx.execute<
      TerminalAuditFinding & {
        from_state: string | null;
        attempt_count: number | null;
        updated_count: number;
        previous_analysis_status: string | null;
      }
    >(sql`
      WITH queue_lock AS MATERIALIZED (
        SELECT id, queue_status, attempt_count
        FROM security_analysis_queue
        WHERE ${transitionGuard}
        FOR UPDATE
      ),
      finding_update AS (
        UPDATE security_findings
        SET ${findingSet}
        WHERE id = ${claim.findingId}::uuid
          AND EXISTS (SELECT 1 FROM queue_lock)
          AND ${ignoredReasonGuard}
        RETURNING ${terminalAuditFindingColumns}
      ),
      queue_update AS (
        UPDATE security_analysis_queue
        SET ${queueSet}
        WHERE id IN (SELECT id FROM queue_lock)
          AND EXISTS (SELECT 1 FROM finding_update)
        RETURNING attempt_count
      )
      SELECT
        (SELECT queue_status FROM queue_lock) AS from_state,
        (SELECT attempt_count FROM queue_update) AS attempt_count,
        (SELECT count(*)::int FROM queue_update) AS updated_count,
        (SELECT queue_status FROM queue_lock) AS previous_analysis_status,
        ef.*
      FROM (SELECT 1) AS anchor
      LEFT JOIN finding_update ef ON true
    `);

    const row = result.rows[0];
    if (!row || row.updated_count === 0 || row.from_state === null) {
      return { transitioned: false };
    }

    if (outcome.type === 'triage-only-completed') {
      await insertTerminalAnalysisAuditEvent(tx, {
        previousAnalysisStatus: row.previous_analysis_status,
        finding: row,
        attemptToken: claim.claimToken,
        outcome: { type: 'completed', analysis: outcome.analysis },
      });
    } else if (outcome.type === 'start-failed') {
      await insertTerminalAnalysisAuditEvent(tx, {
        previousAnalysisStatus: row.previous_analysis_status,
        finding: row,
        attemptToken: claim.claimToken,
        outcome: { type: 'failed', failureCode: outcome.failureCode },
      });
    }

    return {
      transitioned: true,
      fromState: analysisQueueStatus(row.from_state),
      attemptCount: row.attempt_count ?? null,
    };
  });
}

function queueStatusForOutcome(
  outcome: AnalysisStartLifecycleOutcome
): 'queued' | 'running' | 'completed' | 'failed' {
  if (outcome.type === 'triage-only-completed') return 'completed';
  if (outcome.type === 'sandbox-running') return 'running';
  return outcome.queueStatus;
}

function shouldIncrementAttempt(
  claim: AnalysisStartLifecycleClaim,
  outcome: AnalysisStartLifecycleOutcome
): boolean {
  if (outcome.type === 'start-failed') return outcome.incrementAttempt;
  return claim.source === 'scheduled';
}

function startFindingSet(outcome: AnalysisStartLifecycleOutcome): SQL {
  if (outcome.type === 'triage-only-completed') {
    return sql`
      analysis_status = 'completed',
      analysis = ${JSON.stringify(outcome.analysis)}::jsonb,
      analysis_error = NULL,
      analysis_completed_at = now(),
      updated_at = now()
    `;
  }

  if (outcome.type === 'start-failed') {
    return outcome.queueStatus === 'failed'
      ? sql`
          analysis_status = 'failed',
          analysis_error = ${outcome.errorMessage},
          analysis_completed_at = now(),
          updated_at = now()
        `
      : sql`
          analysis_status = NULL,
          analysis_error = NULL,
          analysis_completed_at = NULL,
          updated_at = now()
        `;
  }

  return sql`
    analysis_status = 'running',
    session_id = ${outcome.cloudAgentSessionId},
    cli_session_id = ${outcome.kiloSessionId},
    analysis_started_at = coalesce(analysis_started_at, now()),
    updated_at = now()
  `;
}
