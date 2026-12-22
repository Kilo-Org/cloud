import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * Canonical security analysis lifecycle contract.
 *
 * `security_analysis_queue.queue_status` (with its claim/attempt/failure fields)
 * is the authoritative lifecycle state for admitted analyses. The
 * `security_findings.analysis_status` column is a backward-compatible
 * projection kept in sync atomically by every transition. Findings without a
 * queue row (pre-queue manual start reservations and legacy standalone
 * analyses) fall back to the finding projection.
 */

export const SECURITY_ANALYSIS_QUEUE_STATUS = {
  QUEUED: 'queued',
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
} as const;

export type SecurityAnalysisQueueStatus =
  (typeof SECURITY_ANALYSIS_QUEUE_STATUS)[keyof typeof SECURITY_ANALYSIS_QUEUE_STATUS];

export const SECURITY_ANALYSIS_QUEUE_STATUSES = [
  SECURITY_ANALYSIS_QUEUE_STATUS.QUEUED,
  SECURITY_ANALYSIS_QUEUE_STATUS.PENDING,
  SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING,
  SECURITY_ANALYSIS_QUEUE_STATUS.COMPLETED,
  SECURITY_ANALYSIS_QUEUE_STATUS.FAILED,
] as const;

export const ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES = [
  SECURITY_ANALYSIS_QUEUE_STATUS.PENDING,
  SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING,
] as const;

export const TERMINAL_SECURITY_ANALYSIS_QUEUE_STATUSES = [
  SECURITY_ANALYSIS_QUEUE_STATUS.COMPLETED,
  SECURITY_ANALYSIS_QUEUE_STATUS.FAILED,
] as const;

export const SecurityFindingAnalysisStatus = {
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
} as const;

export type SecurityFindingAnalysisStatus =
  (typeof SecurityFindingAnalysisStatus)[keyof typeof SecurityFindingAnalysisStatus];

export const SECURITY_FINDING_ANALYSIS_STATUSES = [
  SecurityFindingAnalysisStatus.PENDING,
  SecurityFindingAnalysisStatus.RUNNING,
  SecurityFindingAnalysisStatus.COMPLETED,
  SecurityFindingAnalysisStatus.FAILED,
] as const;

export const INFLIGHT_SECURITY_FINDING_ANALYSIS_STATUSES = [
  SecurityFindingAnalysisStatus.PENDING,
  SecurityFindingAnalysisStatus.RUNNING,
] as const;

export const TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES = [
  SecurityFindingAnalysisStatus.COMPLETED,
  SecurityFindingAnalysisStatus.FAILED,
] as const;

export function isSecurityAnalysisQueueStatus(
  value: string | null | undefined
): value is SecurityAnalysisQueueStatus {
  return (
    value === SECURITY_ANALYSIS_QUEUE_STATUS.QUEUED ||
    value === SECURITY_ANALYSIS_QUEUE_STATUS.PENDING ||
    value === SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING ||
    value === SECURITY_ANALYSIS_QUEUE_STATUS.COMPLETED ||
    value === SECURITY_ANALYSIS_QUEUE_STATUS.FAILED
  );
}

export function isActiveAnalysisQueueStatus(
  value: string | null | undefined
): value is (typeof ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES)[number] {
  return (
    value === SECURITY_ANALYSIS_QUEUE_STATUS.PENDING ||
    value === SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING
  );
}

export function isTerminalAnalysisQueueStatus(
  value: string | null | undefined
): value is (typeof TERMINAL_SECURITY_ANALYSIS_QUEUE_STATUSES)[number] {
  return (
    value === SECURITY_ANALYSIS_QUEUE_STATUS.COMPLETED ||
    value === SECURITY_ANALYSIS_QUEUE_STATUS.FAILED
  );
}

export function normalizeFindingAnalysisStatus(
  value: string | null | undefined
): SecurityFindingAnalysisStatus | null {
  return value === SecurityFindingAnalysisStatus.PENDING ||
    value === SecurityFindingAnalysisStatus.RUNNING ||
    value === SecurityFindingAnalysisStatus.COMPLETED ||
    value === SecurityFindingAnalysisStatus.FAILED
    ? value
    : null;
}

export function normalizeAnalysisQueueStatus(value: string): SecurityAnalysisQueueStatus {
  return isSecurityAnalysisQueueStatus(value) ? value : SECURITY_ANALYSIS_QUEUE_STATUS.PENDING;
}

export function normalizeAnalysisQueueStatusOrNull(
  value: string | null | undefined
): SecurityAnalysisQueueStatus | null {
  return value != null && isSecurityAnalysisQueueStatus(value) ? value : null;
}

export function isInflightFindingAnalysisStatus(
  value: string | null | undefined
): value is (typeof INFLIGHT_SECURITY_FINDING_ANALYSIS_STATUSES)[number] {
  return (
    value === SecurityFindingAnalysisStatus.PENDING ||
    value === SecurityFindingAnalysisStatus.RUNNING
  );
}

export function isTerminalFindingAnalysisStatus(
  value: string | null | undefined
): value is (typeof TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES)[number] {
  return (
    value === SecurityFindingAnalysisStatus.COMPLETED ||
    value === SecurityFindingAnalysisStatus.FAILED
  );
}

/**
 * SQL list fragments keep raw queries on the same status contract without
 * changing their literal (non-parameterized) shape.
 */
export function sqlStatusListSql(statuses: readonly string[]): SQL {
  return sql.raw(statuses.map(status => `'${status.replaceAll("'", "''")}'`).join(', '));
}

export function sqlStringLiteral(value: string): SQL {
  return sql.raw(`'${value.replaceAll("'", "''")}'`);
}

export function analysisQueueStatusPredicate(
  column: SQLWrapper,
  statuses: readonly SecurityAnalysisQueueStatus[] = SECURITY_ANALYSIS_QUEUE_STATUSES
): SQL {
  return sql`${column} IN (${sqlStatusListSql(statuses)})`;
}

export function findingAnalysisStatusPredicate(
  column: SQLWrapper,
  statuses: readonly SecurityFindingAnalysisStatus[] = SECURITY_FINDING_ANALYSIS_STATUSES
): SQL {
  return sql`${column} IN (${sqlStatusListSql(statuses)})`;
}

export function activeAnalysisQueuePredicate(column: SQLWrapper): SQL {
  return analysisQueueStatusPredicate(column, ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES);
}

export function terminalFindingAnalysisPredicate(column: SQLWrapper): SQL {
  return findingAnalysisStatusPredicate(column, TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES);
}

export function inflightFindingAnalysisPredicate(column: SQLWrapper): SQL {
  return findingAnalysisStatusPredicate(column, INFLIGHT_SECURITY_FINDING_ANALYSIS_STATUSES);
}

/**
 * Effective in-flight predicate used by admission caps:
 * - findings with an in-flight projection count (queue-absence fallback);
 * - findings with no projection count while their canonical queue row is active;
 * - a legacy terminal finding projection always wins over a stale active queue row.
 */
export function effectiveInflightAnalysisPredicate(
  findingStatusColumn: SQLWrapper,
  queueStatusColumn: SQLWrapper
): SQL {
  return sql`(
    ${inflightFindingAnalysisPredicate(findingStatusColumn)}
    OR (
      ${findingStatusColumn} IS NULL
      AND ${activeAnalysisQueuePredicate(queueStatusColumn)}
    )
  )`;
}

/**
 * An active queue row only authorizes work while the finding projection is not
 * a legacy terminal state. Completed/failed finding state wins over stale
 * active queue rows left behind by pre-consolidation drift.
 */
export function activeAnalysisQueueNotOverriddenByTerminalFindingPredicate(
  queueStatusColumn: SQLWrapper,
  findingStatusColumn: SQLWrapper
): SQL {
  return sql`(
    ${activeAnalysisQueuePredicate(queueStatusColumn)}
    AND (
      ${findingStatusColumn} IS NULL
      OR NOT (${terminalFindingAnalysisPredicate(findingStatusColumn)})
    )
  )`;
}

export type FindingAnalysisProjection =
  | { type: 'preserve' }
  | { type: 'clear-pending' }
  | { type: 'clear' }
  | { type: 'set'; status: SecurityFindingAnalysisStatus };

/**
 * Canonical projection of a queue status onto the finding projection.
 *
 * `queued` preserves the previous analysis outcome: reopening a completed or
 * failed finding preserves its last result until a new attempt starts.
 * `pending`, `running`, `completed` and `failed` project directly.
 */
export const QUEUE_STATUS_FINDING_PROJECTION = {
  queued: { type: 'preserve' },
  pending: { type: 'set', status: SecurityFindingAnalysisStatus.PENDING },
  running: { type: 'set', status: SecurityFindingAnalysisStatus.RUNNING },
  completed: { type: 'set', status: SecurityFindingAnalysisStatus.COMPLETED },
  failed: { type: 'set', status: SecurityFindingAnalysisStatus.FAILED },
} as const satisfies Record<SecurityAnalysisQueueStatus, FindingAnalysisProjection>;

export type AnalysisLifecycleTransition =
  | 'reserve-pending'
  | 'start-sandbox-running'
  | 'start-triage-completed'
  | 'start-failed-terminal'
  | 'start-failed-retryable'
  | 'start-failed-pre-launch'
  | 'callback-completed'
  | 'callback-failed'
  | 'callback-superseded'
  | 'callback-already-terminal'
  | 'prelaunch-skip'
  | 'prelaunch-requeue'
  | 'reopen-queued'
  | 'dequeue-superseded'
  | 'stale-requeue'
  | 'stale-unconfirmed-failed'
  | 'stale-run-lost'
  | 'restart-reset';

const TRANSITION_PROJECTIONS: Record<AnalysisLifecycleTransition, FindingAnalysisProjection> = {
  'reserve-pending': QUEUE_STATUS_FINDING_PROJECTION.pending,
  'start-sandbox-running': QUEUE_STATUS_FINDING_PROJECTION.running,
  'start-triage-completed': QUEUE_STATUS_FINDING_PROJECTION.completed,
  'start-failed-terminal': QUEUE_STATUS_FINDING_PROJECTION.failed,
  'start-failed-retryable': { type: 'clear' },
  'start-failed-pre-launch': { type: 'clear-pending' },
  'callback-completed': QUEUE_STATUS_FINDING_PROJECTION.completed,
  'callback-failed': QUEUE_STATUS_FINDING_PROJECTION.failed,
  'callback-superseded': { type: 'clear' },
  'callback-already-terminal': { type: 'preserve' },
  'prelaunch-skip': { type: 'clear-pending' },
  'prelaunch-requeue': { type: 'clear-pending' },
  'reopen-queued': { type: 'clear-pending' },
  'dequeue-superseded': { type: 'clear-pending' },
  'stale-requeue': { type: 'clear' },
  'stale-unconfirmed-failed': QUEUE_STATUS_FINDING_PROJECTION.failed,
  'stale-run-lost': QUEUE_STATUS_FINDING_PROJECTION.failed,
  'restart-reset': { type: 'clear' },
};

export function projectFindingAnalysisStatus(
  transition: AnalysisLifecycleTransition
): FindingAnalysisProjection {
  return TRANSITION_PROJECTIONS[transition];
}

export function projectFindingAnalysisStatusForQueueStatus(
  queueStatus: SecurityAnalysisQueueStatus
): FindingAnalysisProjection {
  return QUEUE_STATUS_FINDING_PROJECTION[queueStatus];
}

export function projectedFindingAnalysisStatus(
  transition: AnalysisLifecycleTransition
): SecurityFindingAnalysisStatus {
  const projection = projectFindingAnalysisStatus(transition);
  if (projection.type !== 'set') {
    throw new Error(`Lifecycle transition ${transition} does not project a status`);
  }
  return projection.status;
}

export function queueStatusProjectsFindingAnalysisStatus(
  queueStatus: SecurityAnalysisQueueStatus
): SecurityFindingAnalysisStatus | null {
  const projection = projectFindingAnalysisStatusForQueueStatus(queueStatus);
  return projection.type === 'set' ? projection.status : null;
}

export type AnalysisCallbackAttemptState = 'running' | 'not-yet-running' | 'inactive';

export type ResolvedSecurityAnalysisLifecycle = {
  queueStatus: SecurityAnalysisQueueStatus | null;
  findingAnalysisStatus: SecurityFindingAnalysisStatus | null;
  effectiveStatus: SecurityAnalysisQueueStatus;
  isActive: boolean;
  isInflight: boolean;
  isTerminal: boolean;
  callbackAttemptState: AnalysisCallbackAttemptState;
  /** True when a legacy terminal finding projection overrode a stale active queue row. */
  legacyTerminalOverride: boolean;
};

/**
 * Resolve the effective lifecycle from canonical queue state plus the finding
 * projection. Legacy terminal finding state wins over a stale active queue row
 * so pre-existing in-flight drift is never downgraded back to active work.
 * Findings without a queue row fall back to the finding projection.
 */
export function resolveSecurityAnalysisLifecycle(params: {
  queueStatus?: string | null;
  findingAnalysisStatus?: string | null;
}): ResolvedSecurityAnalysisLifecycle {
  const queueStatus = normalizeAnalysisQueueStatusOrNull(params.queueStatus);
  const findingAnalysisStatus = normalizeFindingAnalysisStatus(params.findingAnalysisStatus);

  if (findingAnalysisStatus !== null && isTerminalFindingAnalysisStatus(findingAnalysisStatus)) {
    return {
      queueStatus,
      findingAnalysisStatus,
      effectiveStatus: findingAnalysisStatus,
      isActive: false,
      isInflight: false,
      isTerminal: true,
      callbackAttemptState: 'inactive',
      legacyTerminalOverride: queueStatus !== null && isActiveAnalysisQueueStatus(queueStatus),
    };
  }

  if (queueStatus === null) {
    const isInflight =
      findingAnalysisStatus !== null && isInflightFindingAnalysisStatus(findingAnalysisStatus);
    return {
      queueStatus: null,
      findingAnalysisStatus,
      effectiveStatus: findingAnalysisStatus ?? SECURITY_ANALYSIS_QUEUE_STATUS.QUEUED,
      isActive: isInflight,
      isInflight,
      isTerminal: false,
      callbackAttemptState:
        findingAnalysisStatus === SecurityFindingAnalysisStatus.RUNNING
          ? 'running'
          : findingAnalysisStatus === SecurityFindingAnalysisStatus.PENDING
            ? 'not-yet-running'
            : 'inactive',
      legacyTerminalOverride: false,
    };
  }

  const isActive = isActiveAnalysisQueueStatus(queueStatus);
  const isTerminal = isTerminalAnalysisQueueStatus(queueStatus);
  const callbackAttemptState: AnalysisCallbackAttemptState =
    queueStatus === SECURITY_ANALYSIS_QUEUE_STATUS.PENDING
      ? 'not-yet-running'
      : queueStatus === SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING &&
          findingAnalysisStatus === SecurityFindingAnalysisStatus.RUNNING
        ? 'running'
        : 'inactive';

  return {
    queueStatus,
    findingAnalysisStatus,
    effectiveStatus: queueStatus,
    isActive,
    isInflight: isActive,
    isTerminal,
    callbackAttemptState,
    legacyTerminalOverride: false,
  };
}

export type LegacyAnalysisDriftResolution = {
  queueStatus: SecurityAnalysisQueueStatus | null;
  proposedQueueStatus: SecurityAnalysisQueueStatus | null;
  findingAnalysisStatus: SecurityFindingAnalysisStatus | null;
  drifted: boolean;
};

/**
 * Legacy drift resolution for stale recovery: a terminal finding projection (or
 * a running finding behind a stale pending queue row) wins over the active queue
 * status it drifted from. A terminal finding is never downgraded.
 */
export function resolveLegacyAnalysisDrift(params: {
  queueStatus?: string | null;
  findingAnalysisStatus?: string | null;
}): LegacyAnalysisDriftResolution {
  const queueStatus = normalizeAnalysisQueueStatusOrNull(params.queueStatus);
  const findingAnalysisStatus = normalizeFindingAnalysisStatus(params.findingAnalysisStatus);
  const legacyFindingWins =
    queueStatus !== null &&
    isActiveAnalysisQueueStatus(queueStatus) &&
    findingAnalysisStatus !== null &&
    (isTerminalFindingAnalysisStatus(findingAnalysisStatus) ||
      (queueStatus === SECURITY_ANALYSIS_QUEUE_STATUS.PENDING &&
        findingAnalysisStatus === SecurityFindingAnalysisStatus.RUNNING));

  if (legacyFindingWins && findingAnalysisStatus !== queueStatus) {
    return {
      queueStatus,
      proposedQueueStatus: findingAnalysisStatus,
      findingAnalysisStatus,
      drifted: true,
    };
  }

  return {
    queueStatus,
    proposedQueueStatus: queueStatus,
    findingAnalysisStatus,
    drifted: false,
  };
}
