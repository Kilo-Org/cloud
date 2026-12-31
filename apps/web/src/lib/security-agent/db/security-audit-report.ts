import 'server-only';
import { captureException, startSpan } from '@sentry/nextjs';
import { security_audit_log, security_findings } from '@kilocode/db/schema';
import { SecurityAuditLogAction, SecurityAuditLogActorType } from '@kilocode/db/schema-types';
import {
  isSecuritySeverity,
  SecuritySeverity,
  SecuritySeveritySchema,
} from '@kilocode/app-shared/security-agent';
import {
  isDisallowedAuditJsonKey,
  REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS,
} from '@kilocode/worker-utils/security-finding-audit';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import * as z from 'zod';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

export const SECURITY_AGENT_AUDIT_REPORT_VERSION = 1;
export const SECURITY_AGENT_AUDIT_REPORT_PAGE_SIZE = 1000;
export const SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS = 10_000;
export const SECURITY_AGENT_AUDIT_REPORT_MAX_SERIALIZED_BYTES = 8 * 1024 * 1024;
export const SECURITY_AGENT_AUDIT_REPORT_REQUEST_TIMEOUT_MS = 25_000;
export const SECURITY_AGENT_AUDIT_REPORT_QUERY_TIMEOUT_MS = 8_000;
/**
 * Headroom kept between a statement's `statement_timeout` and the request deadline, so
 * PostgreSQL's cancellation reaches the client before the request's client-side backstop
 * fires and the request still ends within its budget.
 */
export const SECURITY_AGENT_AUDIT_REPORT_BACKSTOP_GRACE_MS = 500;

const DateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const IsoTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

// Date.parse rolls impossible calendar days over instead of rejecting them, so
// PostgreSQL would be the first place some invalid timestamps fail, after the
// request has already entered the report query. Validate the components UTC
// accepts before any timestamp reaches a ::timestamptz cast.
function isValidIsoTimestamp(value: string): boolean {
  const match = IsoTimestampPattern.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysInMonth !== undefined && day <= daysInMonth;
}

const IsoTimestampSchema = z.string().refine(isValidIsoTimestamp, 'Invalid ISO timestamp');
type SecurityAgentAuditReportFailureStage = 'data_through' | 'budget' | 'scan' | 'request';

export class SecurityAgentAuditReportQueryError extends Error {
  constructor(
    message = 'Report query did not finish',
    readonly stage: SecurityAgentAuditReportFailureStage = 'request'
  ) {
    super(message);
    this.name = 'SecurityAgentAuditReportQueryError';
  }
}

export type SecurityAgentAuditReportTimeouts = {
  requestMs: number;
  queryMs: number;
};

/**
 * One report call's time budget. `requestDeadlineAt` bounds the whole assembly - every
 * statement gets at most the time left before it, and a statement that cannot start in
 * that window fails with stage `request` - and `queryTimeoutMs` bounds a single
 * statement. Tests pass a shorter budget; production uses the exported constants.
 */
type AuditReportBudget = {
  readonly requestDeadlineAt: number;
  readonly queryTimeoutMs: number;
  /**
   * The statement timeout currently active for this transaction. `SET LOCAL` only needs
   * to be re-issued when the shrinking request budget drops below this value.
   */
  appliedTimeoutMs: number | null;
};

function createAuditReportBudget(
  timeouts: Partial<SecurityAgentAuditReportTimeouts>
): AuditReportBudget {
  const requestMs = timeouts.requestMs ?? SECURITY_AGENT_AUDIT_REPORT_REQUEST_TIMEOUT_MS;
  const queryMs = timeouts.queryMs ?? SECURITY_AGENT_AUDIT_REPORT_QUERY_TIMEOUT_MS;

  for (const [name, value] of [
    ['requestMs', requestMs],
    ['queryMs', queryMs],
  ] as const) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Audit report ${name} must be a positive integer, received ${String(value)}`);
    }
  }

  return {
    requestDeadlineAt: Date.now() + requestMs,
    queryTimeoutMs: queryMs,
    appliedTimeoutMs: null,
  };
}

const SecurityAgentAuditReportStateFilterSchema = z.enum([
  'open',
  'fixed',
  'ignored',
  'closed',
  'dismissed',
  'superseded',
  'deleted',
]);

export const SecurityAgentAuditReportInputSchema = z.object({
  startDate: DateOnlySchema.optional(),
  endDate: DateOnlySchema.optional(),
  severity: SecuritySeveritySchema.optional(),
  state: SecurityAgentAuditReportStateFilterSchema.optional(),
  repoFullName: z.string().trim().min(1).optional(),
});

export const SecurityAgentAuditReportFindingEventsInputSchema =
  SecurityAgentAuditReportInputSchema.extend({
    findingId: z.string().uuid(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z
      .object({
        effectiveAt: IsoTimestampSchema,
        id: z.string().uuid(),
      })
      .optional(),
    dataThrough: IsoTimestampSchema.optional(),
  });

export type SecurityAgentAuditReportFindingEventsInput = z.infer<
  typeof SecurityAgentAuditReportFindingEventsInputSchema
>;

export const SECURITY_AGENT_AUDIT_REPORT_FINDING_EVENTS_DEFAULT_LIMIT = 20;
export const SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START = '2026-06-22T00:00:00.000Z';

export type SecurityAgentAuditReportInput = z.infer<typeof SecurityAgentAuditReportInputSchema>;

export type SecurityAgentAuditReportFilters = Pick<
  SecurityAgentAuditReportInput,
  'severity' | 'state' | 'repoFullName'
>;

export type SecurityAgentAuditReportOwner =
  | { type: 'user'; id: string; displayName: string }
  | { type: 'organization'; id: string; displayName: string };

export type SecurityAgentAuditReportActor =
  | {
      type: 'user';
      id: string | null;
      displayName: string;
      masked: boolean;
      /**
       * Present only on a masked actor: which identity the report hides. A
       * localized client picks its label from this rather than from the
       * English `displayName`, and an older client simply ignores it.
       */
      maskedKind?: 'kilo_admin' | 'user';
    }
  | { type: 'system'; displayName: string; masked: false };

export type SecurityAgentAuditReportEvent = {
  id: string;
  action: SecurityAuditLogAction;
  label: string;
  occurredAt: string;
  sourceOccurredAt: string | null;
  recordedAt: string;
  actor: SecurityAgentAuditReportActor;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  legacySupplemental: boolean;
};

export type SecurityAgentAuditSlaEvidence =
  | { status: 'unknown'; deadline: string | null; reason: string }
  | {
      status: 'terminal_met' | 'terminal_missed' | 'open_within_deadline' | 'open_past_deadline';
      deadline: string;
      terminalAt: string | null;
    };

export type SecurityFindingAuditSection = {
  findingId: string;
  source: string | null;
  sourceId: string | null;
  repository: string | null;
  title: string;
  severity: SecuritySeverity | 'unknown';
  status: string | null;
  packageName: string | null;
  packageEcosystem: string | null;
  manifestPath: string | null;
  patchedVersion: string | null;
  ghsaId: string | null;
  cveId: string | null;
  cweIds: string[];
  cvssScore: string | number | null;
  dependabotUrl: string | null;
  firstDetectedAt: string | null;
  canonicalFindingId: string | null;
  deleted: boolean;
  sla: SecurityAgentAuditSlaEvidence;
  events: SecurityAgentAuditReportEvent[];
  hasLegacySupplementalActivity: boolean;
};

export type SecurityAgentAuditReport = {
  reportVersion: typeof SECURITY_AGENT_AUDIT_REPORT_VERSION;
  owner: SecurityAgentAuditReportOwner;
  period: {
    start: string;
    endExclusive: string;
    displayEnd: string;
    timeZone: 'UTC';
  };
  generatedAt: string;
  dataThrough: string;
  reliableCoverageStart: string;
  evidenceBasis: 'recorded_by_kilo';
  hasLegacySupplementalActivity: boolean;
  totalFindingCount: number;
  availableRepositories: string[];
  summary: {
    findingCount: number;
    activityCount: number;
    bySeverity: Record<SecuritySeverity, number>;
    byAction: Record<string, number>;
  };
  findings: SecurityFindingAuditSection[];
};

export type SecurityFindingAuditSummary = Omit<SecurityFindingAuditSection, 'events'>;

export type SecurityAgentAuditReportSummary = Omit<SecurityAgentAuditReport, 'findings'> & {
  findings: SecurityFindingAuditSummary[];
};

export type SecurityAgentAuditReportFindingEventsCursor = {
  effectiveAt: string;
  id: string;
};

export type SecurityAgentAuditReportFindingEventsPage = {
  events: SecurityAgentAuditReportEvent[];
  nextCursor: SecurityAgentAuditReportFindingEventsCursor | null;
};

type NormalizedAuditReportPeriod = SecurityAgentAuditReport['period'];

type AuditReportRow = {
  id: string;
  action: SecurityAuditLogAction;
  actor_id: string | null;
  actor_name: string | null;
  actor_type: SecurityAuditLogActorType | null;
  before_state: Record<string, unknown> | null;
  after_state: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  finding_id: string | null;
  resource_type: string;
  resource_id: string;
  occurred_at: string | null;
  source_occurred_at: string | null;
  finding_snapshot: Record<string, unknown> | null;
  effective_at: string;
};

type AuditReportCurrentFinding = {
  findingId: string;
  snapshot: Record<string, unknown>;
};

type AuditReportFindingCutoffState = {
  findingId: string;
  snapshot: Record<string, unknown> | null;
  deleted: boolean;
};

const ACTION_LABELS: Partial<Record<SecurityAuditLogAction, string>> = {
  [SecurityAuditLogAction.FindingCreated]: 'Imported',
  [SecurityAuditLogAction.FindingSeverityChanged]: 'Severity changed',
  [SecurityAuditLogAction.FindingStatusChange]: 'Status changed',
  [SecurityAuditLogAction.FindingDismissed]: 'Dismissed',
  [SecurityAuditLogAction.FindingAutoDismissed]: 'Auto dismissed',
  [SecurityAuditLogAction.FindingSuperseded]: 'Superseded',
  [SecurityAuditLogAction.FindingAnalysisCompleted]: 'Analysis completed',
  [SecurityAuditLogAction.FindingAnalysisFailed]: 'Analysis failed',
  [SecurityAuditLogAction.RemediationQueued]: 'Remediation requested',
  [SecurityAuditLogAction.RemediationPrOpened]: 'PR opened',
  [SecurityAuditLogAction.RemediationFailed]: 'Remediation failed',
  [SecurityAuditLogAction.RemediationBlocked]: 'Remediation blocked',
  [SecurityAuditLogAction.RemediationNoChangesNeeded]: 'No changes needed',
  [SecurityAuditLogAction.RemediationCancelled]: 'Cancelled',
  [SecurityAuditLogAction.FindingDeleted]: 'Deleted',
};

const EMPTY_SEVERITY_COUNTS = {
  [SecuritySeverity.CRITICAL]: 0,
  [SecuritySeverity.HIGH]: 0,
  [SecuritySeverity.MEDIUM]: 0,
  [SecuritySeverity.LOW]: 0,
} satisfies Record<SecuritySeverity, number>;

type AuditEventEvidenceFields = {
  beforeState: readonly string[];
  afterState: readonly string[];
  metadata: readonly string[];
};

const ACTION_EVIDENCE_FIELDS: Partial<Record<SecurityAuditLogAction, AuditEventEvidenceFields>> = {
  [SecurityAuditLogAction.FindingCreated]: {
    beforeState: [],
    afterState: ['status', 'severity'],
    metadata: ['source_alert_number'],
  },
  [SecurityAuditLogAction.FindingSeverityChanged]: {
    beforeState: ['severity'],
    afterState: ['severity'],
    metadata: ['source_alert_number'],
  },
  [SecurityAuditLogAction.FindingStatusChange]: {
    beforeState: ['status'],
    afterState: ['status', 'fixed_at', 'reason_code'],
    metadata: ['source_alert_number', 'source_state'],
  },
  [SecurityAuditLogAction.FindingDismissed]: {
    beforeState: ['status'],
    afterState: ['status', 'reason_code'],
    metadata: ['reason_code', 'source_alert_number'],
  },
  [SecurityAuditLogAction.FindingAutoDismissed]: {
    beforeState: ['status'],
    afterState: ['status', 'reason_code'],
    // `confidence` is the triage confidence that met the auto-dismiss
    // threshold; the sandbox policy path records none.
    metadata: ['reason_code', 'source_alert_number', 'confidence'],
  },
  [SecurityAuditLogAction.FindingSuperseded]: {
    beforeState: ['status'],
    afterState: ['status', 'reason_code'],
    metadata: ['source_alert_number'],
  },
  [SecurityAuditLogAction.FindingAnalysisCompleted]: {
    beforeState: ['analysis_status'],
    afterState: [
      'analysis_status',
      'structured_extraction_status',
      'suggested_action',
      'confidence',
      'is_exploitable',
    ],
    metadata: [],
  },
  [SecurityAuditLogAction.FindingAnalysisFailed]: {
    beforeState: ['analysis_status'],
    afterState: ['analysis_status'],
    metadata: ['failure_code'],
  },
  [SecurityAuditLogAction.RemediationQueued]: {
    beforeState: [],
    afterState: ['remediation_status', 'attempt_number'],
    metadata: ['origin'],
  },
  [SecurityAuditLogAction.RemediationPrOpened]: {
    beforeState: ['remediation_status'],
    afterState: ['remediation_status', 'pr_number', 'pr_draft'],
    metadata: ['origin', 'pr_url', 'validation_count'],
  },
  [SecurityAuditLogAction.RemediationFailed]: {
    beforeState: ['remediation_status'],
    afterState: ['remediation_status', 'failure_code'],
    metadata: ['origin', 'failure_code'],
  },
  [SecurityAuditLogAction.RemediationBlocked]: {
    beforeState: ['remediation_status'],
    afterState: ['remediation_status', 'blocked_reason_code'],
    metadata: ['origin', 'blocked_reason_code'],
  },
  [SecurityAuditLogAction.RemediationNoChangesNeeded]: {
    beforeState: ['remediation_status'],
    afterState: ['remediation_status'],
    metadata: ['origin'],
  },
  [SecurityAuditLogAction.RemediationCancelled]: {
    beforeState: ['remediation_status'],
    afterState: ['remediation_status'],
    metadata: ['origin'],
  },
  [SecurityAuditLogAction.FindingDeleted]: {
    beforeState: ['status'],
    afterState: ['deleted'],
    metadata: [],
  },
};

const EMPTY_EVIDENCE_FIELDS = {
  beforeState: [],
  afterState: [],
  metadata: [],
} satisfies AuditEventEvidenceFields;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function defaultSecurityAgentAuditReportInput(
  now = new Date()
): Required<Pick<SecurityAgentAuditReportInput, 'startDate' | 'endDate'>> {
  const endDate = formatUtcDate(startOfUtcDay(now));
  const startDate = formatUtcDate(addUtcDays(parseUtcDateOnly(endDate), -89));
  return { startDate, endDate };
}

export function normalizeSecurityAgentAuditReportPeriod(
  input: SecurityAgentAuditReportInput,
  now = new Date()
): NormalizedAuditReportPeriod {
  const defaults = defaultSecurityAgentAuditReportInput(now);
  const startDate = input.startDate ?? defaults.startDate;
  const endDate = input.endDate ?? defaults.endDate;

  DateOnlySchema.parse(startDate);
  DateOnlySchema.parse(endDate);

  const start = parseUtcDateOnly(startDate);
  const endInclusive = parseUtcDateOnly(endDate);
  const today = startOfUtcDay(now);

  if (start.getTime() > endInclusive.getTime()) {
    throw new Error('Report start date must be before or equal to end date');
  }
  if (endInclusive.getTime() > today.getTime()) {
    throw new Error('Report end date cannot be in the future');
  }

  const inclusiveDays = utcDayDiff(start, endInclusive) + 1;
  if (inclusiveDays > 90) {
    throw new Error('Report range cannot exceed 90 inclusive UTC calendar days');
  }

  const endExclusive = addUtcDays(endInclusive, 1);
  return {
    start: start.toISOString(),
    endExclusive: endExclusive.toISOString(),
    displayEnd: endDate,
    timeZone: 'UTC',
  };
}

export async function getSecurityAgentAuditReport(params: {
  owner: SecurityAgentAuditReportOwner;
  input: SecurityAgentAuditReportInput;
  isRequestingUserKiloAdmin: boolean;
  timeouts?: Partial<SecurityAgentAuditReportTimeouts>;
}): Promise<SecurityAgentAuditReport> {
  const parsedInput = SecurityAgentAuditReportInputSchema.parse(params.input);
  const period = normalizeSecurityAgentAuditReportPeriod(parsedInput);
  const filters: SecurityAgentAuditReportFilters = {
    severity: parsedInput.severity,
    state: parsedInput.state,
    repoFullName: parsedInput.repoFullName,
  };
  const generatedAt = new Date().toISOString();
  const startedAt = Date.now();
  const budget = createAuditReportBudget(params.timeouts ?? {});
  let eventCount: number | null = null;

  return await startSpan(
    {
      name: 'security-agent.audit-report',
      op: 'security_agent.report',
    },
    async span => {
      span.setAttribute('security_agent.audit_report.owner_type', params.owner.type);
      span.setAttribute(
        'security_agent.audit_report.report_version',
        SECURITY_AGENT_AUDIT_REPORT_VERSION
      );

      try {
        const report = await withSecurityAgentAuditReportTimeout(
          assembleSecurityAgentAuditReport({
            ...params,
            period,
            filters,
            generatedAt,
            budget,
            onEventCount: count => {
              eventCount = count;
            },
          }),
          Math.max(1, budget.requestDeadlineAt - Date.now()),
          'request'
        );

        span.setAttribute('security_agent.audit_report.duration_ms', Date.now() - startedAt);
        span.setAttribute(
          'security_agent.audit_report.event_count_bucket',
          securityAgentAuditReportEventCountBucket(report.summary.activityCount)
        );
        span.setAttribute('security_agent.audit_report.failure_stage', 'none');
        return report;
      } catch (error) {
        const failureStage =
          error instanceof SecurityAgentAuditReportQueryError ? error.stage : 'request';
        const eventCountBucket = securityAgentAuditReportEventCountBucket(eventCount);
        span.setAttribute('security_agent.audit_report.duration_ms', Date.now() - startedAt);
        span.setAttribute('security_agent.audit_report.event_count_bucket', eventCountBucket);
        span.setAttribute('security_agent.audit_report.failure_stage', failureStage);
        captureException(error, {
          tags: {
            operation: 'security_agent.audit_report',
            owner_type: params.owner.type,
            report_version: String(SECURITY_AGENT_AUDIT_REPORT_VERSION),
            failure_stage: failureStage,
            event_count_bucket: eventCountBucket,
          },
        });
        throw error;
      }
    }
  );
}

async function assembleSecurityAgentAuditReport(params: {
  owner: SecurityAgentAuditReportOwner;
  period: NormalizedAuditReportPeriod;
  filters: SecurityAgentAuditReportFilters;
  generatedAt: string;
  isRequestingUserKiloAdmin: boolean;
  budget: AuditReportBudget;
  onEventCount: (eventCount: number) => void;
}): Promise<SecurityAgentAuditReport> {
  const { dataThrough, rows, cutoffStates, currentFindings } = await db.transaction(
    async tx => {
      const dataThrough = await getDatabaseNow(tx, params.budget);
      const rows = await scanReportRows(
        tx,
        params.owner,
        params.period,
        params.budget,
        params.onEventCount
      );

      const findingIds = Array.from(
        new Set(
          rows.map(getRowFindingId).filter((findingId): findingId is string => Boolean(findingId))
        )
      );
      const { cutoffStates, currentFindings } = await loadReportFindingContext(
        tx,
        params.owner,
        findingIds,
        params.budget
      );

      return { dataThrough, rows, cutoffStates, currentFindings };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );

  // The transaction rolled back on any budget failure, so reaching this point with an
  // expired deadline means only the client-side backstop is left to win the race: skip
  // building and serializing a report the caller has already stopped waiting for.
  if (Date.now() >= params.budget.requestDeadlineAt) {
    throw new SecurityAgentAuditReportQueryError('Report query did not finish', 'request');
  }

  const report = buildSecurityAgentAuditReportFromRows({
    owner: params.owner,
    period: params.period,
    filters: params.filters,
    generatedAt: params.generatedAt,
    dataThrough,
    rows,
    cutoffStates,
    currentFindings,
    isRequestingUserKiloAdmin: params.isRequestingUserKiloAdmin,
  });
  assertSecurityAgentAuditReportSerializedByteBudget(report);
  return report;
}

type AuditReportSummaryFindingRow = {
  finding_id: string;
  activity_count: number | string;
  first_effective_at: string;
  in_period_deleted: boolean;
  has_legacy_supplemental: boolean;
  by_action: unknown;
  source: string | null;
  source_id: string | null;
  repo_full_name: string | null;
  title: string | null;
  severity: string | null;
  status: string | null;
  package_name: string | null;
  package_ecosystem: string | null;
  manifest_path: string | null;
  patched_version: string | null;
  ghsa_id: string | null;
  cve_id: string | null;
  cwe_ids: unknown;
  cvss_score: unknown;
  dependabot_html_url: string | null;
  first_detected_at: string | null;
  canonical_finding_id: string | null;
  sla_due_at: string | null;
  fixed_at: string | null;
};

type AuditReportSummaryCutoffRow = {
  finding_id: string;
  deleted: boolean;
  has_cutoff_snapshot: boolean;
  status: string | null;
  canonical_finding_id: string | null;
  sla_due_at: string | null;
  fixed_at: string | null;
};

type AuditReportFindingDescriptor = {
  findingId: string;
  rows: AuditReportRow[];
  cutoffState: AuditReportFindingCutoffState | undefined;
  currentFindingSnapshot: Record<string, unknown> | undefined;
  repository: string | null;
  severity: SecuritySeverity | 'unknown';
  displayState: string;
};

function compareAuditReportRows(left: AuditReportRow, right: AuditReportRow): number {
  return left.effective_at.localeCompare(right.effective_at) || left.id.localeCompare(right.id);
}

function latestFindingSnapshotInTimelineOrder(
  rows: AuditReportRow[]
): Record<string, unknown> | null {
  let latestRow: AuditReportRow | null = null;
  for (const row of rows) {
    if (!row.finding_snapshot) continue;
    if (!latestRow || compareAuditReportRows(row, latestRow) > 0) latestRow = row;
  }
  return latestRow?.finding_snapshot ?? null;
}

function findDisplayState(
  deleted: boolean,
  canonicalFindingId: string | null,
  status: string | null
): string {
  if (deleted) return 'deleted';
  if (canonicalFindingId) return 'superseded';
  if (status === 'open') return 'open';
  if (status === 'fixed') return 'fixed';
  if (status === 'ignored' || status === 'dismissed') return 'dismissed';
  return 'unknown';
}

function describeAuditReportFinding(params: {
  findingId: string;
  rows: AuditReportRow[];
  cutoffState: AuditReportFindingCutoffState | undefined;
  currentFindingSnapshot: Record<string, unknown> | undefined;
}): AuditReportFindingDescriptor {
  const latestSnapshot = latestFindingSnapshotInTimelineOrder(params.rows);
  const descriptiveSnapshot = mergeSnapshotFallback(latestSnapshot, params.currentFindingSnapshot);
  const stateSnapshot =
    params.cutoffState?.snapshot ?? latestSnapshot ?? params.currentFindingSnapshot ?? null;
  const deleted = params.cutoffState
    ? params.cutoffState.deleted
    : params.rows.some(row => row.action === SecurityAuditLogAction.FindingDeleted);
  const canonicalFindingId = stringFromSnapshot(stateSnapshot, 'canonical_finding_id');
  return {
    ...params,
    repository: stringFromSnapshot(descriptiveSnapshot, 'repo_full_name'),
    severity: severityFromSnapshot(descriptiveSnapshot),
    displayState: findDisplayState(
      deleted,
      canonicalFindingId,
      stringFromSnapshot(stateSnapshot, 'status')
    ),
  };
}

export async function getSecurityAgentAuditReportSummary(params: {
  owner: SecurityAgentAuditReportOwner;
  input: SecurityAgentAuditReportInput;
  isRequestingUserKiloAdmin: boolean;
  timeouts?: Partial<SecurityAgentAuditReportTimeouts>;
}): Promise<SecurityAgentAuditReportSummary> {
  const parsedInput = SecurityAgentAuditReportInputSchema.parse(params.input);
  const period = normalizeSecurityAgentAuditReportPeriod(parsedInput);
  const filters: SecurityAgentAuditReportFilters = {
    severity: parsedInput.severity,
    state: parsedInput.state,
    repoFullName: parsedInput.repoFullName,
  };
  const generatedAt = new Date().toISOString();
  const startedAt = Date.now();
  const budget = createAuditReportBudget(params.timeouts ?? {});

  return await startSpan(
    { name: 'security-agent.audit-report-summary', op: 'security_agent.report' },
    async span => {
      span.setAttribute('security_agent.audit_report.owner_type', params.owner.type);
      span.setAttribute(
        'security_agent.audit_report.report_version',
        SECURITY_AGENT_AUDIT_REPORT_VERSION
      );

      try {
        const report = await withSecurityAgentAuditReportTimeout(
          assembleSecurityAgentAuditReportSummary({
            owner: params.owner,
            period,
            filters,
            generatedAt,
            budget,
          }),
          Math.max(1, budget.requestDeadlineAt - Date.now()),
          'request'
        );

        span.setAttribute('security_agent.audit_report.duration_ms', Date.now() - startedAt);
        span.setAttribute(
          'security_agent.audit_report.event_count_bucket',
          securityAgentAuditReportEventCountBucket(report.summary.activityCount)
        );
        span.setAttribute('security_agent.audit_report.failure_stage', 'none');
        return report;
      } catch (error) {
        const failureStage =
          error instanceof SecurityAgentAuditReportQueryError ? error.stage : 'request';
        span.setAttribute('security_agent.audit_report.duration_ms', Date.now() - startedAt);
        span.setAttribute(
          'security_agent.audit_report.event_count_bucket',
          securityAgentAuditReportEventCountBucket(null)
        );
        span.setAttribute('security_agent.audit_report.failure_stage', failureStage);
        captureException(error, {
          tags: {
            operation: 'security_agent.audit_report_summary',
            owner_type: params.owner.type,
            report_version: String(SECURITY_AGENT_AUDIT_REPORT_VERSION),
            failure_stage: failureStage,
          },
        });
        throw error;
      }
    }
  );
}

async function assembleSecurityAgentAuditReportSummary(params: {
  owner: SecurityAgentAuditReportOwner;
  period: NormalizedAuditReportPeriod;
  filters: SecurityAgentAuditReportFilters;
  generatedAt: string;
  budget: AuditReportBudget;
}): Promise<SecurityAgentAuditReportSummary> {
  const { dataThrough, findingRows, cutoffRows } = await db.transaction(
    async tx => {
      const dataThrough = await getDatabaseNow(tx, params.budget);
      const findingRows = await queryAuditReportSummaryFindingRows(
        tx,
        params.owner,
        params.period,
        params.budget
      );
      const activityCount = findingRows.reduce(
        (total, row) => total + Number(row.activity_count),
        0
      );
      if (activityCount > SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS) {
        throw new SecurityAgentAuditReportQueryError(
          'Report event count exceeds v1 tested budget',
          'budget'
        );
      }
      const cutoffRows = await queryAuditReportSummaryCutoffRows(
        tx,
        params.owner,
        findingRows.map(row => row.finding_id),
        params.budget
      );

      return { dataThrough, findingRows, cutoffRows };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );

  if (Date.now() >= params.budget.requestDeadlineAt) {
    throw new SecurityAgentAuditReportQueryError('Report query did not finish', 'request');
  }

  const summary = buildSecurityAgentAuditReportSummaryFromFindingRows({
    owner: params.owner,
    period: params.period,
    filters: params.filters,
    generatedAt: params.generatedAt,
    dataThrough,
    findingRows,
    cutoffRows,
  });
  assertSecurityAgentAuditReportSerializedByteBudget(summary);
  return summary;
}

async function queryAuditReportSummaryFindingRows(
  tx: DrizzleTransaction,
  owner: SecurityAgentAuditReportOwner,
  period: NormalizedAuditReportPeriod,
  budget: AuditReportBudget
): Promise<AuditReportSummaryFindingRow[]> {
  const effectiveAt = reportEffectiveAtSql();
  const findingId = reportFindingIdSql();
  const result = await runAuditReportQuery(tx, budget, 'scan', () =>
    tx.execute<AuditReportSummaryFindingRow>(sql`
      WITH report_rows AS (
        SELECT
          ${findingId} AS finding_id,
          ${security_audit_log.action} AS action,
          ${effectiveAt} AS effective_at,
          ${security_audit_log.id} AS id,
          ${security_audit_log.created_at} AS created_at,
          ${security_audit_log.occurred_at} AS occurred_at,
          ${security_audit_log.finding_id} AS finding_id_value,
          ${security_audit_log.finding_snapshot} AS finding_snapshot
        FROM ${security_audit_log}
        WHERE ${and(...baseReportConditions(owner, period))}
        LIMIT ${SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS + 1}
      ),
      aggregated AS (
        SELECT
          finding_id,
          count(*)::int AS activity_count,
          to_char(
            min(effective_at) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
          ) AS first_effective_at,
          coalesce(
            bool_or(action = ${SecurityAuditLogAction.FindingDeleted}),
            false
          ) AS in_period_deleted,
          coalesce(
            bool_or(occurred_at IS NULL OR finding_id_value IS NULL),
            false
          ) AS has_legacy_supplemental
        FROM report_rows
        GROUP BY finding_id
      ),
      action_totals AS (
        SELECT finding_id, jsonb_object_agg(action, action_count) AS by_action
        FROM (
          SELECT finding_id, action, count(*)::int AS action_count
          FROM report_rows
          GROUP BY finding_id, action
        ) grouped_actions
        GROUP BY finding_id
      ),
      latest_snapshots AS (
        SELECT DISTINCT ON (finding_id)
          finding_id,
          finding_snapshot ->> 'source' AS source,
          jsonb_exists(finding_snapshot, 'source') AS has_source,
          finding_snapshot ->> 'source_id' AS source_id,
          jsonb_exists(finding_snapshot, 'source_id') AS has_source_id,
          finding_snapshot ->> 'repo_full_name' AS repo_full_name,
          jsonb_exists(finding_snapshot, 'repo_full_name') AS has_repo_full_name,
          finding_snapshot ->> 'title' AS title,
          jsonb_exists(finding_snapshot, 'title') AS has_title,
          finding_snapshot ->> 'severity' AS severity,
          jsonb_exists(finding_snapshot, 'severity') AS has_severity,
          finding_snapshot ->> 'status' AS status,
          finding_snapshot ->> 'package_name' AS package_name,
          jsonb_exists(finding_snapshot, 'package_name') AS has_package_name,
          finding_snapshot ->> 'package_ecosystem' AS package_ecosystem,
          jsonb_exists(finding_snapshot, 'package_ecosystem') AS has_package_ecosystem,
          finding_snapshot ->> 'manifest_path' AS manifest_path,
          jsonb_exists(finding_snapshot, 'manifest_path') AS has_manifest_path,
          finding_snapshot ->> 'patched_version' AS patched_version,
          jsonb_exists(finding_snapshot, 'patched_version') AS has_patched_version,
          finding_snapshot ->> 'ghsa_id' AS ghsa_id,
          jsonb_exists(finding_snapshot, 'ghsa_id') AS has_ghsa_id,
          finding_snapshot ->> 'cve_id' AS cve_id,
          jsonb_exists(finding_snapshot, 'cve_id') AS has_cve_id,
          jsonb_exists(finding_snapshot, 'cwe_ids') AS has_cwe_ids,
          finding_snapshot -> 'cwe_ids' AS cwe_ids,
          jsonb_exists(finding_snapshot, 'cvss_score') AS has_cvss_score,
          finding_snapshot -> 'cvss_score' AS cvss_score,
          finding_snapshot ->> 'dependabot_html_url' AS dependabot_html_url,
          jsonb_exists(finding_snapshot, 'dependabot_html_url') AS has_dependabot_html_url,
          finding_snapshot ->> 'first_detected_at' AS first_detected_at,
          jsonb_exists(finding_snapshot, 'first_detected_at') AS has_first_detected_at,
          finding_snapshot ->> 'canonical_finding_id' AS canonical_finding_id,
          finding_snapshot ->> 'sla_due_at' AS sla_due_at,
          jsonb_exists(finding_snapshot, 'sla_due_at') AS has_sla_due_at,
          finding_snapshot ->> 'fixed_at' AS fixed_at
        FROM report_rows
        WHERE finding_snapshot IS NOT NULL
        ORDER BY finding_id, effective_at DESC, id DESC
      ),
      timeline_first_detected AS (
        SELECT DISTINCT ON (finding_id)
          finding_id,
          finding_snapshot ->> 'first_detected_at' AS first_detected_at
        FROM report_rows
        WHERE jsonb_exists(finding_snapshot, 'first_detected_at')
        ORDER BY finding_id, effective_at DESC, id DESC
      ),
      timeline_sla_due AS (
        SELECT DISTINCT ON (finding_id)
          finding_id,
          finding_snapshot ->> 'sla_due_at' AS sla_due_at
        FROM report_rows
        WHERE jsonb_exists(finding_snapshot, 'sla_due_at')
        ORDER BY finding_id, effective_at DESC, id DESC
      )
      SELECT
        aggregated.finding_id,
        aggregated.activity_count,
        aggregated.first_effective_at,
        aggregated.in_period_deleted,
        aggregated.has_legacy_supplemental,
        coalesce(action_totals.by_action, '{}'::jsonb) AS by_action,
        CASE
          WHEN latest_snapshots.has_source THEN latest_snapshots.source
          ELSE current_findings.source
        END AS source,
        CASE
          WHEN latest_snapshots.has_source_id THEN latest_snapshots.source_id
          ELSE current_findings.source_id
        END AS source_id,
        CASE
          WHEN latest_snapshots.has_repo_full_name THEN latest_snapshots.repo_full_name
          ELSE current_findings.repo_full_name
        END AS repo_full_name,
        CASE
          WHEN latest_snapshots.has_title THEN latest_snapshots.title
          ELSE current_findings.title
        END AS title,
        CASE
          WHEN latest_snapshots.has_severity THEN latest_snapshots.severity
          ELSE current_findings.severity
        END AS severity,
        CASE
          WHEN latest_snapshots.finding_id IS NOT NULL THEN latest_snapshots.status
          ELSE current_findings.status
        END AS status,
        CASE
          WHEN latest_snapshots.has_package_name THEN latest_snapshots.package_name
          ELSE current_findings.package_name
        END AS package_name,
        CASE
          WHEN latest_snapshots.has_package_ecosystem THEN latest_snapshots.package_ecosystem
          ELSE current_findings.package_ecosystem
        END AS package_ecosystem,
        CASE
          WHEN latest_snapshots.has_manifest_path THEN latest_snapshots.manifest_path
          ELSE current_findings.manifest_path
        END AS manifest_path,
        CASE
          WHEN latest_snapshots.has_patched_version THEN latest_snapshots.patched_version
          ELSE current_findings.patched_version
        END AS patched_version,
        CASE
          WHEN latest_snapshots.has_ghsa_id THEN latest_snapshots.ghsa_id
          ELSE current_findings.ghsa_id
        END AS ghsa_id,
        CASE
          WHEN latest_snapshots.has_cve_id THEN latest_snapshots.cve_id
          ELSE current_findings.cve_id
        END AS cve_id,
        CASE
          WHEN latest_snapshots.has_cwe_ids
            THEN latest_snapshots.cwe_ids
          ELSE to_jsonb(current_findings.cwe_ids)
        END AS cwe_ids,
        CASE
          WHEN latest_snapshots.has_cvss_score
            THEN latest_snapshots.cvss_score
          ELSE to_jsonb(current_findings.cvss_score::text)
        END AS cvss_score,
        CASE
          WHEN latest_snapshots.has_dependabot_html_url THEN latest_snapshots.dependabot_html_url
          ELSE current_findings.dependabot_html_url
        END AS dependabot_html_url,
        coalesce(
          NULLIF(
            CASE
              WHEN latest_snapshots.finding_id IS NULL THEN NULL
              WHEN latest_snapshots.has_first_detected_at THEN
                latest_snapshots.first_detected_at
              ELSE timeline_first_detected.first_detected_at
            END,
            ''
          ),
          NULLIF(
            CASE
              WHEN latest_snapshots.finding_id IS NOT NULL
                AND latest_snapshots.has_first_detected_at THEN
                latest_snapshots.first_detected_at
              ELSE coalesce(
                latest_snapshots.first_detected_at,
                to_char(
                  current_findings.first_detected_at AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
                )
              )
            END,
            ''
          )
        ) AS first_detected_at,
        latest_snapshots.canonical_finding_id AS canonical_finding_id,
        CASE
          WHEN latest_snapshots.finding_id IS NULL THEN NULL
          WHEN latest_snapshots.has_sla_due_at THEN latest_snapshots.sla_due_at
          ELSE timeline_sla_due.sla_due_at
        END AS sla_due_at,
        latest_snapshots.fixed_at AS fixed_at
      FROM aggregated
      LEFT JOIN action_totals ON action_totals.finding_id = aggregated.finding_id
      LEFT JOIN latest_snapshots ON latest_snapshots.finding_id = aggregated.finding_id
      LEFT JOIN timeline_first_detected
        ON timeline_first_detected.finding_id = aggregated.finding_id
      LEFT JOIN timeline_sla_due ON timeline_sla_due.finding_id = aggregated.finding_id
      LEFT JOIN ${security_findings} AS current_findings
        ON current_findings.id = aggregated.finding_id::uuid
        AND ${
          owner.type === 'user'
            ? sql`current_findings.owned_by_user_id = ${owner.id}`
            : sql`current_findings.owned_by_organization_id = ${owner.id}`
        }
    `)
  );
  return result.rows;
}

async function queryAuditReportSummaryCutoffRows(
  tx: DrizzleTransaction,
  owner: SecurityAgentAuditReportOwner,
  findingIds: string[],
  budget: AuditReportBudget
): Promise<AuditReportSummaryCutoffRow[]> {
  if (findingIds.length === 0) return [];

  const effectiveAt = reportEffectiveAtSql();
  const cutoffFindingId = reportFindingIdSql();
  const findingIdentityCondition = or(
    sql`${security_audit_log.finding_id} = ANY(${sql.param(findingIds)}::uuid[])`,
    and(
      eq(security_audit_log.resource_type, 'security_finding'),
      sql`${security_audit_log.resource_id} = ANY(${sql.param(findingIds)}::text[])`
    )
  );
  if (!findingIdentityCondition) {
    throw new SecurityAgentAuditReportQueryError('Report cutoff identity query failed', 'scan');
  }

  const cutoffConditions = [
    owner.type === 'user'
      ? eq(security_audit_log.owned_by_user_id, owner.id)
      : eq(security_audit_log.owned_by_organization_id, owner.id),
    inArray(security_audit_log.action, [...REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS]),
    lte(effectiveAt, reportDataThroughSql()),
    lte(security_audit_log.created_at, reportDataThroughSql()),
    findingIdentityCondition,
  ];

  const result = await runAuditReportQuery(tx, budget, 'scan', () =>
    tx.execute<AuditReportSummaryCutoffRow>(sql`
      WITH cutoff_events AS (
        SELECT
          ${cutoffFindingId} AS finding_id,
          ${security_audit_log.action} AS action,
          ${effectiveAt} AS effective_at,
          ${security_audit_log.created_at} AS created_at,
          ${security_audit_log.id} AS id,
          ${security_audit_log.finding_snapshot} AS finding_snapshot
        FROM ${security_audit_log}
        WHERE ${and(...cutoffConditions)}
      ),
      cutoff_flags AS (
        SELECT
          finding_id,
          coalesce(
            bool_or(action = ${SecurityAuditLogAction.FindingDeleted}),
            false
          ) AS deleted
        FROM cutoff_events
        GROUP BY finding_id
      ),
      cutoff_latest AS (
        SELECT DISTINCT ON (finding_id)
          finding_id,
          finding_snapshot
        FROM cutoff_events
        WHERE finding_snapshot IS NOT NULL
        ORDER BY finding_id, effective_at DESC, created_at DESC, id DESC
      )
      SELECT
        cutoff_flags.finding_id,
        cutoff_flags.deleted,
        cutoff_latest.finding_snapshot IS NOT NULL AS has_cutoff_snapshot,
        cutoff_latest.finding_snapshot ->> 'status' AS status,
        cutoff_latest.finding_snapshot ->> 'canonical_finding_id' AS canonical_finding_id,
        cutoff_latest.finding_snapshot ->> 'sla_due_at' AS sla_due_at,
        cutoff_latest.finding_snapshot ->> 'fixed_at' AS fixed_at
      FROM cutoff_flags
      LEFT JOIN cutoff_latest ON cutoff_latest.finding_id = cutoff_flags.finding_id
    `)
  );
  return result.rows;
}

export function buildSecurityAgentAuditReportSummaryFromFindingRows(params: {
  owner: SecurityAgentAuditReportOwner;
  period: NormalizedAuditReportPeriod;
  filters?: SecurityAgentAuditReportFilters;
  generatedAt: string;
  dataThrough: string;
  findingRows?: AuditReportSummaryFindingRow[];
  rows?: AuditReportSummaryFindingRow[];
  cutoffRows?: AuditReportSummaryCutoffRow[];
  cutoffStates?: AuditReportFindingCutoffState[];
  isRequestingUserKiloAdmin?: boolean;
}): SecurityAgentAuditReportSummary {
  const findingRows = params.findingRows ?? params.rows ?? [];
  const cutoffRows =
    params.cutoffRows ??
    params.cutoffStates?.map(state => ({
      finding_id: state.findingId,
      deleted: state.deleted,
      has_cutoff_snapshot: state.snapshot !== null,
      status: stringFromSnapshot(state.snapshot, 'status'),
      canonical_finding_id: stringFromSnapshot(state.snapshot, 'canonical_finding_id'),
      sla_due_at: stringFromSnapshot(state.snapshot, 'sla_due_at'),
      fixed_at: stringFromSnapshot(state.snapshot, 'fixed_at'),
    })) ??
    [];
  const cutoffByFindingId = new Map(cutoffRows.map(row => [row.finding_id, row]));
  const hasActiveFilters = Boolean(
    params.filters?.severity !== undefined ||
    params.filters?.state !== undefined ||
    params.filters?.repoFullName !== undefined
  );

  const descriptors = findingRows.map(row => {
    const cutoff = cutoffByFindingId.get(row.finding_id);
    // The full report treats an existing cutoff snapshot as one authoritative
    // state snapshot: fields it omits or records as null are absent state, not
    // an invitation to revive the latest in-period value. Only a missing cutoff
    // snapshot falls back to the summary row.
    const cutoffSnapshot = cutoff?.has_cutoff_snapshot ? cutoff : undefined;
    const status = cutoffSnapshot ? cutoffSnapshot.status : row.status;
    const canonicalFindingId = cutoffSnapshot
      ? cutoffSnapshot.canonical_finding_id
      : row.canonical_finding_id;
    const deleted = cutoff ? cutoff.deleted : row.in_period_deleted;
    const slaDueAt = cutoffSnapshot ? cutoffSnapshot.sla_due_at : row.sla_due_at;
    const fixedAt = cutoffSnapshot ? cutoffSnapshot.fixed_at : row.fixed_at;
    const stateSnapshot: Record<string, unknown> | null =
      status === null && canonicalFindingId === null && slaDueAt === null && fixedAt === null
        ? null
        : {
            ...(status === null ? {} : { status }),
            ...(canonicalFindingId === null ? {} : { canonical_finding_id: canonicalFindingId }),
            ...(slaDueAt === null ? {} : { sla_due_at: slaDueAt }),
            ...(fixedAt === null ? {} : { fixed_at: fixedAt }),
          };
    const descriptiveSnapshot: Record<string, unknown> = {
      ...(row.source === null ? {} : { source: row.source }),
      ...(row.source_id === null ? {} : { source_id: row.source_id }),
      ...(row.repo_full_name === null ? {} : { repo_full_name: row.repo_full_name }),
      ...(row.title === null ? {} : { title: row.title }),
      ...(row.severity === null ? {} : { severity: row.severity }),
      ...(row.package_name === null ? {} : { package_name: row.package_name }),
      ...(row.package_ecosystem === null ? {} : { package_ecosystem: row.package_ecosystem }),
      ...(row.manifest_path === null ? {} : { manifest_path: row.manifest_path }),
      ...(row.patched_version === null ? {} : { patched_version: row.patched_version }),
      ...(row.ghsa_id === null ? {} : { ghsa_id: row.ghsa_id }),
      ...(row.cve_id === null ? {} : { cve_id: row.cve_id }),
      ...(row.cwe_ids === null || row.cwe_ids === undefined ? {} : { cwe_ids: row.cwe_ids }),
      ...(row.cvss_score === null || row.cvss_score === undefined
        ? {}
        : { cvss_score: row.cvss_score }),
      ...(row.dependabot_html_url === null ? {} : { dependabot_html_url: row.dependabot_html_url }),
      ...(row.first_detected_at === null ? {} : { first_detected_at: row.first_detected_at }),
    };
    const severity = severityFromSnapshot(descriptiveSnapshot);
    const repository = stringFromSnapshot(descriptiveSnapshot, 'repo_full_name');
    const title =
      stringFromSnapshot(descriptiveSnapshot, 'title') ?? `Security Finding ${row.finding_id}`;
    return {
      descriptor: {
        findingId: row.finding_id,
        repository,
        severity,
        displayState: findDisplayState(deleted, canonicalFindingId, status),
        firstEffectiveAt: row.first_effective_at,
        activityCount: Number(row.activity_count),
        byAction: parseActionCounts(row.by_action),
        finding: {
          findingId: row.finding_id,
          source: stringFromSnapshot(descriptiveSnapshot, 'source'),
          sourceId: stringFromSnapshot(descriptiveSnapshot, 'source_id'),
          repository,
          title,
          severity,
          status,
          packageName: stringFromSnapshot(descriptiveSnapshot, 'package_name'),
          packageEcosystem: stringFromSnapshot(descriptiveSnapshot, 'package_ecosystem'),
          manifestPath: stringFromSnapshot(descriptiveSnapshot, 'manifest_path'),
          patchedVersion: stringFromSnapshot(descriptiveSnapshot, 'patched_version'),
          ghsaId: stringFromSnapshot(descriptiveSnapshot, 'ghsa_id'),
          cveId: stringFromSnapshot(descriptiveSnapshot, 'cve_id'),
          cweIds: stringArrayFromSnapshot(descriptiveSnapshot, 'cwe_ids'),
          cvssScore: cvssFromSnapshot(descriptiveSnapshot),
          dependabotUrl: safeUrl(stringFromSnapshot(descriptiveSnapshot, 'dependabot_html_url')),
          firstDetectedAt: stringFromSnapshot(descriptiveSnapshot, 'first_detected_at'),
          canonicalFindingId,
          deleted,
          sla: buildSlaEvidence(stateSnapshot, params.dataThrough, deleted),
          hasLegacySupplementalActivity: row.has_legacy_supplemental,
        } satisfies SecurityFindingAuditSummary,
      },
    };
  });

  const matchingDescriptors = hasActiveFilters
    ? descriptors.filter(({ descriptor }) => {
        if (
          params.filters?.severity !== undefined &&
          descriptor.severity !== params.filters.severity
        ) {
          return false;
        }
        if (
          params.filters?.repoFullName !== undefined &&
          descriptor.repository !== params.filters.repoFullName
        ) {
          return false;
        }
        if (params.filters?.state !== undefined) {
          const matchesState =
            params.filters.state === 'closed'
              ? descriptor.displayState === 'fixed' || descriptor.displayState === 'dismissed'
              : params.filters.state === 'ignored'
                ? descriptor.displayState === 'dismissed'
                : descriptor.displayState === params.filters.state;
          if (!matchesState) return false;
        }
        return true;
      })
    : descriptors;

  matchingDescriptors.sort(
    (left, right) =>
      left.descriptor.firstEffectiveAt.localeCompare(right.descriptor.firstEffectiveAt) ||
      (left.descriptor.repository ?? '').localeCompare(right.descriptor.repository ?? '') ||
      left.descriptor.finding.title.localeCompare(right.descriptor.finding.title) ||
      left.descriptor.findingId.localeCompare(right.descriptor.findingId)
  );

  const findings = matchingDescriptors.map(({ descriptor }) => descriptor.finding);
  const bySeverity = { ...EMPTY_SEVERITY_COUNTS };
  for (const finding of findings) {
    if (finding.severity !== 'unknown') bySeverity[finding.severity] += 1;
  }
  const byAction: Record<string, number> = {};
  let activityCount = 0;
  for (const { descriptor } of matchingDescriptors) {
    activityCount += descriptor.activityCount;
    for (const [action, count] of Object.entries(descriptor.byAction)) {
      byAction[action] = (byAction[action] ?? 0) + count;
    }
  }
  const availableRepositories = Array.from(
    new Set(
      descriptors
        .map(({ descriptor }) => descriptor.repository)
        .filter((repository): repository is string => Boolean(repository))
    )
  ).sort((left, right) => left.localeCompare(right));

  return {
    reportVersion: SECURITY_AGENT_AUDIT_REPORT_VERSION,
    owner: params.owner,
    period: params.period,
    generatedAt: params.generatedAt,
    dataThrough: params.dataThrough,
    reliableCoverageStart: SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START,
    evidenceBasis: 'recorded_by_kilo',
    hasLegacySupplementalActivity: findings.some(finding => finding.hasLegacySupplementalActivity),
    totalFindingCount: descriptors.length,
    availableRepositories,
    summary: {
      findingCount: findings.length,
      activityCount,
      bySeverity,
      byAction,
    },
    findings,
  };
}

function parseActionCounts(value: unknown): Record<string, number> {
  const parsed = typeof value === 'string' ? parseJsonObject(value) : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const counts: Record<string, number> = {};
  for (const [action, count] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof count === 'number' && Number.isFinite(count)) {
      counts[action] = count;
    } else if (typeof count === 'string' && Number.isFinite(Number(count))) {
      counts[action] = Number(count);
    }
  }
  return counts;
}

function parseJsonObject(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export async function getSecurityAgentAuditReportFindingEvents(params: {
  owner: SecurityAgentAuditReportOwner;
  input: SecurityAgentAuditReportFindingEventsInput;
  isRequestingUserKiloAdmin: boolean;
  timeouts?: Partial<SecurityAgentAuditReportTimeouts>;
}): Promise<SecurityAgentAuditReportFindingEventsPage> {
  const parsedInput = SecurityAgentAuditReportFindingEventsInputSchema.parse(params.input);
  const period = normalizeSecurityAgentAuditReportPeriod(parsedInput);
  const budget = createAuditReportBudget(params.timeouts ?? {});
  const startedAt = Date.now();
  const limit = parsedInput.limit ?? SECURITY_AGENT_AUDIT_REPORT_FINDING_EVENTS_DEFAULT_LIMIT;

  return await startSpan(
    { name: 'security-agent.audit-report-finding-events', op: 'security_agent.report' },
    async span => {
      span.setAttribute('security_agent.audit_report.owner_type', params.owner.type);
      span.setAttribute(
        'security_agent.audit_report.report_version',
        SECURITY_AGENT_AUDIT_REPORT_VERSION
      );

      try {
        const page = await withSecurityAgentAuditReportTimeout(
          assembleSecurityAgentAuditReportFindingEvents({
            owner: params.owner,
            period,
            findingId: parsedInput.findingId,
            limit,
            cursor: parsedInput.cursor,
            dataThrough: parsedInput.dataThrough,
            isRequestingUserKiloAdmin: params.isRequestingUserKiloAdmin,
            budget,
          }),
          Math.max(1, budget.requestDeadlineAt - Date.now()),
          'request'
        );
        span.setAttribute('security_agent.audit_report.duration_ms', Date.now() - startedAt);
        span.setAttribute(
          'security_agent.audit_report.event_count_bucket',
          String(page.events.length)
        );
        span.setAttribute('security_agent.audit_report.failure_stage', 'none');
        return page;
      } catch (error) {
        const failureStage =
          error instanceof SecurityAgentAuditReportQueryError ? error.stage : 'request';
        span.setAttribute('security_agent.audit_report.duration_ms', Date.now() - startedAt);
        span.setAttribute('security_agent.audit_report.failure_stage', failureStage);
        captureException(error, {
          tags: {
            operation: 'security_agent.audit_report_finding_events',
            owner_type: params.owner.type,
            report_version: String(SECURITY_AGENT_AUDIT_REPORT_VERSION),
            failure_stage: failureStage,
          },
        });
        throw error;
      }
    }
  );
}

async function assembleSecurityAgentAuditReportFindingEvents(params: {
  owner: SecurityAgentAuditReportOwner;
  period: NormalizedAuditReportPeriod;
  findingId: string;
  limit: number;
  cursor: SecurityAgentAuditReportFindingEventsCursor | undefined;
  dataThrough: string | undefined;
  isRequestingUserKiloAdmin: boolean;
  budget: AuditReportBudget;
}): Promise<SecurityAgentAuditReportFindingEventsPage> {
  const rows = await db.transaction(
    async tx => {
      const effectiveAt = reportEffectiveAtSql();
      const cursorEffectiveAt = sql<string>`to_char((${effectiveAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const conditions = [
        params.owner.type === 'user'
          ? eq(security_audit_log.owned_by_user_id, params.owner.id)
          : eq(security_audit_log.owned_by_organization_id, params.owner.id),
        inArray(security_audit_log.action, [...REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS]),
        gte(effectiveAt, params.period.start),
        lt(effectiveAt, params.period.endExclusive),
        params.dataThrough === undefined
          ? lte(security_audit_log.created_at, reportDataThroughSql())
          : lte(security_audit_log.created_at, sql`${params.dataThrough}::timestamptz`),
        or(
          eq(security_audit_log.finding_id, params.findingId),
          and(
            isNull(security_audit_log.finding_id),
            eq(security_audit_log.resource_type, 'security_finding'),
            eq(security_audit_log.resource_id, params.findingId)
          )
        ),
      ];
      if (params.cursor !== undefined) {
        conditions.push(
          sql`(${effectiveAt}, ${security_audit_log.id}) > (${params.cursor.effectiveAt}::timestamptz, ${params.cursor.id}::uuid)`
        );
      }

      return await runAuditReportQuery(tx, params.budget, 'scan', () =>
        tx
          .select({
            id: security_audit_log.id,
            action: security_audit_log.action,
            actor_id: security_audit_log.actor_id,
            actor_name: security_audit_log.actor_name,
            actor_type: security_audit_log.actor_type,
            before_state: security_audit_log.before_state,
            after_state: security_audit_log.after_state,
            metadata: security_audit_log.metadata,
            created_at: security_audit_log.created_at,
            finding_id: security_audit_log.finding_id,
            resource_type: security_audit_log.resource_type,
            resource_id: security_audit_log.resource_id,
            occurred_at: security_audit_log.occurred_at,
            source_occurred_at: security_audit_log.source_occurred_at,
            cursor_effective_at: cursorEffectiveAt,
          })
          .from(security_audit_log)
          .where(and(...conditions))
          .orderBy(asc(effectiveAt), asc(security_audit_log.id))
          .limit(params.limit + 1)
      );
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );

  if (Date.now() >= params.budget.requestDeadlineAt) {
    throw new SecurityAgentAuditReportQueryError('Report query did not finish', 'request');
  }

  const hasMore = rows.length > params.limit;
  const pageRows = hasMore ? rows.slice(0, params.limit) : rows;
  const events = pageRows.map(row =>
    buildReportEvent(
      {
        id: row.id,
        action: row.action,
        actor_id: row.actor_id,
        actor_name: row.actor_name,
        actor_type: row.actor_type,
        before_state: row.before_state,
        after_state: row.after_state,
        metadata: row.metadata,
        created_at: row.created_at,
        finding_id: row.finding_id,
        resource_type: row.resource_type,
        resource_id: row.resource_id,
        occurred_at: row.occurred_at,
        source_occurred_at: row.source_occurred_at,
        finding_snapshot: null,
        effective_at: row.cursor_effective_at,
      },
      params.isRequestingUserKiloAdmin
    )
  );
  const lastRow = pageRows.at(-1);
  const nextCursor =
    hasMore && lastRow ? { effectiveAt: lastRow.cursor_effective_at, id: lastRow.id } : null;
  return { events, nextCursor };
}

export function buildSecurityAgentAuditReportFromRows(params: {
  owner: SecurityAgentAuditReportOwner;
  period: NormalizedAuditReportPeriod;
  filters?: SecurityAgentAuditReportFilters;
  generatedAt: string;
  dataThrough: string;
  rows: AuditReportRow[];
  cutoffStates?: AuditReportFindingCutoffState[];
  currentFindings?: AuditReportCurrentFinding[];
  isRequestingUserKiloAdmin: boolean;
}): SecurityAgentAuditReport {
  const groups = new Map<string, AuditReportRow[]>();
  for (const row of params.rows) {
    const findingId = getRowFindingId(row);
    if (!findingId) continue;
    const existing = groups.get(findingId) ?? [];
    existing.push(row);
    groups.set(findingId, existing);
  }

  const cutoffStateByFindingId = new Map(
    params.cutoffStates?.map(state => [state.findingId, state]) ?? []
  );
  const currentFindingByFindingId = new Map(
    params.currentFindings?.map(finding => [finding.findingId, finding.snapshot]) ?? []
  );
  const descriptors = Array.from(groups.entries()).map(([findingId, rows]) =>
    describeAuditReportFinding({
      findingId,
      rows,
      cutoffState: cutoffStateByFindingId.get(findingId),
      currentFindingSnapshot: currentFindingByFindingId.get(findingId),
    })
  );
  const filters = params.filters ?? {};
  const hasActiveFilters = Boolean(
    filters.severity !== undefined ||
    filters.state !== undefined ||
    filters.repoFullName !== undefined
  );
  const matchingDescriptors = hasActiveFilters
    ? descriptors.filter(descriptor => {
        if (filters.severity !== undefined && descriptor.severity !== filters.severity) {
          return false;
        }
        if (filters.repoFullName !== undefined && descriptor.repository !== filters.repoFullName) {
          return false;
        }
        if (filters.state !== undefined) {
          const matchesState =
            filters.state === 'closed'
              ? descriptor.displayState === 'fixed' || descriptor.displayState === 'dismissed'
              : filters.state === 'ignored'
                ? descriptor.displayState === 'dismissed'
                : descriptor.displayState === filters.state;
          if (!matchesState) return false;
        }
        return true;
      })
    : descriptors;

  const findings = matchingDescriptors.map(descriptor =>
    buildFindingSection(
      descriptor.findingId,
      descriptor.rows,
      params,
      descriptor.cutoffState,
      descriptor.currentFindingSnapshot
    )
  );

  findings.sort((left, right) => {
    const leftFirst = left.events[0]?.occurredAt ?? '';
    const rightFirst = right.events[0]?.occurredAt ?? '';
    return (
      leftFirst.localeCompare(rightFirst) ||
      (left.repository ?? '').localeCompare(right.repository ?? '') ||
      left.title.localeCompare(right.title) ||
      left.findingId.localeCompare(right.findingId)
    );
  });

  const bySeverity = { ...EMPTY_SEVERITY_COUNTS };
  for (const finding of findings) {
    if (finding.severity !== 'unknown') bySeverity[finding.severity] += 1;
  }

  const matchingRows = hasActiveFilters
    ? matchingDescriptors.flatMap(descriptor => descriptor.rows)
    : params.rows;
  const byAction: Record<string, number> = {};
  for (const row of matchingRows) {
    byAction[row.action] = (byAction[row.action] ?? 0) + 1;
  }
  const availableRepositories = Array.from(
    new Set(
      descriptors
        .map(descriptor => descriptor.repository)
        .filter((repository): repository is string => Boolean(repository))
    )
  ).sort((left, right) => left.localeCompare(right));

  return {
    reportVersion: SECURITY_AGENT_AUDIT_REPORT_VERSION,
    owner: params.owner,
    period: params.period,
    generatedAt: params.generatedAt,
    dataThrough: params.dataThrough,
    reliableCoverageStart: SECURITY_AGENT_AUDIT_RELIABLE_COVERAGE_START,
    evidenceBasis: 'recorded_by_kilo',
    hasLegacySupplementalActivity: findings.some(finding => finding.hasLegacySupplementalActivity),
    totalFindingCount: descriptors.length,
    availableRepositories,
    summary: {
      findingCount: findings.length,
      activityCount: matchingRows.length,
      bySeverity,
      byAction,
    },
    findings,
  };
}

/**
 * Runs one report statement under the call's budget. The statement gets the smaller of
 * the per-query budget and the time left in the request, applied as a transaction-local
 * `statement_timeout` so PostgreSQL cancels it and the read-only transaction rolls back
 * instead of a timer abandoning a statement that keeps running. Every failure, including
 * a cancellation, becomes a `SecurityAgentAuditReportQueryError` carrying the stage.
 */
async function runAuditReportQuery<T>(
  tx: DrizzleTransaction,
  budget: AuditReportBudget,
  stage: SecurityAgentAuditReportFailureStage,
  run: () => PromiseLike<T>
): Promise<T> {
  const timeoutMs = Math.min(
    budget.queryTimeoutMs,
    budget.requestDeadlineAt - Date.now() - SECURITY_AGENT_AUDIT_REPORT_BACKSTOP_GRACE_MS
  );
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    // The request deadline passed before this statement could be dispatched, so the
    // failure belongs to the request budget, not to the stage of the skipped statement.
    throw new SecurityAgentAuditReportQueryError('Report query did not finish', 'request');
  }

  try {
    // PostgreSQL rejects a parameterized SET. The guard above proves timeoutMs is a
    // positive integer, so the interpolated value cannot carry SQL. The timeout only
    // ever shrinks within a transaction, so re-issue SET LOCAL only when the request
    // deadline tightens below the timeout already active for this transaction.
    if (budget.appliedTimeoutMs === null || timeoutMs < budget.appliedTimeoutMs) {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timeoutMs}'`));
      budget.appliedTimeoutMs = timeoutMs;
    }
    return await run();
  } catch (error) {
    if (error instanceof SecurityAgentAuditReportQueryError) throw error;
    throw new SecurityAgentAuditReportQueryError(
      error instanceof Error ? error.message : 'Report query did not finish',
      stage
    );
  }
}

async function getDatabaseNow(tx: DrizzleTransaction, budget: AuditReportBudget): Promise<string> {
  const { rows } = await runAuditReportQuery(tx, budget, 'data_through', () =>
    tx.execute<{ data_through: string }>(sql`
      SELECT to_char(
        transaction_timestamp() AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      ) AS data_through
    `)
  );
  return rows[0].data_through;
}

async function scanReportRows(
  tx: DrizzleTransaction,
  owner: SecurityAgentAuditReportOwner,
  period: NormalizedAuditReportPeriod,
  budget: AuditReportBudget,
  onEventCount: (eventCount: number) => void
): Promise<AuditReportRow[]> {
  const effectiveAt = reportEffectiveAtSql();
  const rows = await runAuditReportQuery(tx, budget, 'scan', () =>
    tx
      .select({
        id: security_audit_log.id,
        action: security_audit_log.action,
        actor_id: security_audit_log.actor_id,
        actor_name: security_audit_log.actor_name,
        actor_type: security_audit_log.actor_type,
        before_state: security_audit_log.before_state,
        after_state: security_audit_log.after_state,
        metadata: security_audit_log.metadata,
        created_at: security_audit_log.created_at,
        finding_id: security_audit_log.finding_id,
        resource_type: security_audit_log.resource_type,
        resource_id: security_audit_log.resource_id,
        occurred_at: security_audit_log.occurred_at,
        source_occurred_at: security_audit_log.source_occurred_at,
        finding_snapshot: security_audit_log.finding_snapshot,
        effective_at: effectiveAt,
      })
      .from(security_audit_log)
      .where(and(...baseReportConditions(owner, period)))
      .orderBy(asc(effectiveAt), asc(security_audit_log.id))
      .limit(SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS + 1)
  );

  if (rows.length > SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS) {
    onEventCount(rows.length);
    throw new SecurityAgentAuditReportQueryError(
      'Report event count exceeds v1 tested budget',
      'budget'
    );
  }
  onEventCount(rows.length);
  return rows;
}

type ReportFindingContextRow = {
  finding_id: string;
  cutoff_snapshot: Record<string, unknown> | null;
  cutoff_deleted: boolean;
  current_finding_id: string | null;
  source: string | null;
  source_id: string | null;
  repo_full_name: string | null;
  title: string | null;
  severity: string | null;
  status: string | null;
  package_name: string | null;
  package_ecosystem: string | null;
  manifest_path: string | null;
  patched_version: string | null;
  ghsa_id: string | null;
  cve_id: string | null;
  cwe_ids: string[] | null;
  cvss_score: string | null;
  dependabot_html_url: string | null;
  first_detected_at: string | Date | null;
};

async function loadReportFindingContext(
  tx: DrizzleTransaction,
  owner: SecurityAgentAuditReportOwner,
  findingIds: string[],
  budget: AuditReportBudget
): Promise<{
  cutoffStates: AuditReportFindingCutoffState[];
  currentFindings: AuditReportCurrentFinding[];
}> {
  if (findingIds.length === 0) return { cutoffStates: [], currentFindings: [] };

  const effectiveAt = reportEffectiveAtSql();
  const cutoffFindingId = reportFindingIdSql();
  const findingIdentityCondition = or(
    sql`${security_audit_log.finding_id} = ANY(${sql.param(findingIds)}::uuid[])`,
    and(
      eq(security_audit_log.resource_type, 'security_finding'),
      sql`${security_audit_log.resource_id} = ANY(${sql.param(findingIds)}::text[])`
    )
  );
  if (!findingIdentityCondition) {
    throw new SecurityAgentAuditReportQueryError('Report cutoff identity query failed', 'scan');
  }

  const cutoffConditions = [
    owner.type === 'user'
      ? eq(security_audit_log.owned_by_user_id, owner.id)
      : eq(security_audit_log.owned_by_organization_id, owner.id),
    inArray(security_audit_log.action, [...REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS]),
    lte(effectiveAt, reportDataThroughSql()),
    lte(security_audit_log.created_at, reportDataThroughSql()),
    findingIdentityCondition,
  ];
  const currentFindingConditions = [
    sql`${security_findings.id} = ANY(${sql.param(findingIds)}::uuid[])`,
    owner.type === 'user'
      ? eq(security_findings.owned_by_user_id, owner.id)
      : eq(security_findings.owned_by_organization_id, owner.id),
  ];

  const result = await runAuditReportQuery(tx, budget, 'scan', () =>
    tx.execute<ReportFindingContextRow>(sql`
      WITH cutoff AS (
        SELECT
          ${cutoffFindingId} AS finding_id,
          (array_agg(${security_audit_log.finding_snapshot} ORDER BY ${effectiveAt} DESC, ${security_audit_log.created_at} DESC, ${security_audit_log.id} DESC) FILTER (WHERE ${security_audit_log.finding_snapshot} IS NOT NULL))[1] AS snapshot,
          coalesce(bool_or(${security_audit_log.action} = ${SecurityAuditLogAction.FindingDeleted}), false) AS deleted
        FROM ${security_audit_log}
        WHERE ${and(...cutoffConditions)}
        GROUP BY 1
      ),
      current_findings AS (
        SELECT
          ${security_findings.id} AS id,
          ${security_findings.source} AS source,
          ${security_findings.source_id} AS source_id,
          ${security_findings.repo_full_name} AS repo_full_name,
          ${security_findings.title} AS title,
          ${security_findings.severity} AS severity,
          ${security_findings.status} AS status,
          ${security_findings.package_name} AS package_name,
          ${security_findings.package_ecosystem} AS package_ecosystem,
          ${security_findings.manifest_path} AS manifest_path,
          ${security_findings.patched_version} AS patched_version,
          ${security_findings.ghsa_id} AS ghsa_id,
          ${security_findings.cve_id} AS cve_id,
          ${security_findings.cwe_ids} AS cwe_ids,
          ${security_findings.cvss_score} AS cvss_score,
          ${security_findings.dependabot_html_url} AS dependabot_html_url,
          ${security_findings.first_detected_at} AS first_detected_at
        FROM ${security_findings}
        WHERE ${and(...currentFindingConditions)}
      )
      SELECT
        COALESCE(cutoff.finding_id, current_findings.id::text) AS finding_id,
        cutoff.snapshot AS cutoff_snapshot,
        COALESCE(cutoff.deleted, false) AS cutoff_deleted,
        current_findings.id::text AS current_finding_id,
        current_findings.source AS source,
        current_findings.source_id AS source_id,
        current_findings.repo_full_name AS repo_full_name,
        current_findings.title AS title,
        current_findings.severity AS severity,
        current_findings.status AS status,
        current_findings.package_name AS package_name,
        current_findings.package_ecosystem AS package_ecosystem,
        current_findings.manifest_path AS manifest_path,
        current_findings.patched_version AS patched_version,
        current_findings.ghsa_id AS ghsa_id,
        current_findings.cve_id AS cve_id,
        current_findings.cwe_ids AS cwe_ids,
        current_findings.cvss_score AS cvss_score,
        current_findings.dependabot_html_url AS dependabot_html_url,
        current_findings.first_detected_at AS first_detected_at
      FROM cutoff
      FULL OUTER JOIN current_findings ON current_findings.id::text = cutoff.finding_id
    `)
  );

  const contextByFindingId = new Map(result.rows.map(row => [row.finding_id, row]));
  const cutoffStates = findingIds.map(findingId => {
    const state = contextByFindingId.get(findingId);
    return {
      findingId,
      snapshot: state?.cutoff_snapshot ?? null,
      deleted: state?.cutoff_deleted ?? false,
    };
  });
  const currentFindings = result.rows.flatMap(row => {
    if (row.current_finding_id === null) return [];
    return [
      {
        findingId: row.current_finding_id,
        snapshot: {
          finding_id: row.current_finding_id,
          source: row.source,
          source_id: row.source_id,
          repo_full_name: row.repo_full_name,
          title: row.title,
          severity: row.severity,
          status: row.status,
          package_name: row.package_name,
          package_ecosystem: row.package_ecosystem,
          manifest_path: row.manifest_path,
          patched_version: row.patched_version,
          ghsa_id: row.ghsa_id,
          cve_id: row.cve_id,
          cwe_ids: row.cwe_ids,
          cvss_score: row.cvss_score,
          dependabot_html_url: row.dependabot_html_url,
          first_detected_at:
            row.first_detected_at === null
              ? null
              : row.first_detected_at instanceof Date
                ? row.first_detected_at.toISOString()
                : new Date(row.first_detected_at).toISOString(),
        },
      },
    ];
  });

  return { cutoffStates, currentFindings };
}

function baseReportConditions(
  owner: SecurityAgentAuditReportOwner,
  period: NormalizedAuditReportPeriod
) {
  const effectiveAt = reportEffectiveAtSql();
  const findingIdentityCondition = or(
    isNotNull(security_audit_log.finding_id),
    and(
      eq(security_audit_log.resource_type, 'security_finding'),
      sql`${security_audit_log.resource_id}::text ~ ${UUID_PATTERN.source}::text`
    )
  );
  if (!findingIdentityCondition) {
    throw new SecurityAgentAuditReportQueryError('Report finding identity query failed', 'scan');
  }

  return [
    owner.type === 'user'
      ? eq(security_audit_log.owned_by_user_id, owner.id)
      : eq(security_audit_log.owned_by_organization_id, owner.id),
    inArray(security_audit_log.action, [...REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS]),
    gte(effectiveAt, period.start),
    lt(effectiveAt, period.endExclusive),
    lte(security_audit_log.created_at, reportDataThroughSql()),
    findingIdentityCondition,
  ];
}

function reportEffectiveAtSql() {
  return sql<string>`COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})`;
}

function reportDataThroughSql() {
  return sql<string>`transaction_timestamp()`;
}

function reportFindingIdSql() {
  return sql<string>`COALESCE(${security_audit_log.finding_id}::text, ${security_audit_log.resource_id})`;
}

export async function withSecurityAgentAuditReportTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  stage: SecurityAgentAuditReportFailureStage
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new SecurityAgentAuditReportQueryError('Report query did not finish', stage));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

export function securityAgentAuditReportEventCountBucket(eventCount: number | null): string {
  if (eventCount === null) return 'unknown';
  if (eventCount === 0) return '0';
  if (eventCount < 100) return '1-99';
  if (eventCount < 1_000) return '100-999';
  if (eventCount < 5_000) return '1000-4999';
  if (eventCount <= SECURITY_AGENT_AUDIT_REPORT_MAX_EVENTS) return '5000-10000';
  return 'over-budget';
}

type JsonByteLengthWalk = {
  bytes: number;
  exceeded: boolean;
};

type PreparedJsonValue = { serializable: true; value: unknown } | { serializable: false };

function addJsonBytes(walk: JsonByteLengthWalk, bytes: number, stopAt: number): void {
  if (walk.exceeded) return;
  walk.bytes += bytes;
  if (walk.bytes > stopAt) walk.exceeded = true;
}

function jsonStringByteLength(value: string): number {
  let bytes = 2;
  for (const character of value) {
    const codePoint = character.codePointAt(0) as number;
    if (
      codePoint === 0x22 ||
      codePoint === 0x5c ||
      codePoint === 0x08 ||
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0c ||
      codePoint === 0x0d
    ) {
      bytes += 2;
    } else if (codePoint < 0x20) {
      bytes += 6;
    } else if (codePoint < 0x80) {
      bytes += 1;
    } else if (codePoint < 0x800) {
      bytes += 2;
    } else if (codePoint < 0x10000) {
      bytes += codePoint >= 0xd800 && codePoint <= 0xdfff ? 6 : 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

function prepareJsonValue(value: unknown, key: string): PreparedJsonValue {
  let current = value;
  if (current !== null && (typeof current === 'object' || typeof current === 'function')) {
    const toJSON = (current as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      current = (toJSON as (key: string) => unknown).call(current, key);
    }
  }
  if (current === undefined) return { serializable: false };
  const type = typeof current;
  if (type === 'function' || type === 'symbol') return { serializable: false };
  return { serializable: true, value: current };
}

function writeJsonValue(value: unknown, walk: JsonByteLengthWalk, stopAt: number): void {
  if (walk.exceeded) return;
  if (value === null) {
    addJsonBytes(walk, 4, stopAt);
    return;
  }
  const type = typeof value;
  if (type === 'boolean') {
    addJsonBytes(walk, value ? 4 : 5, stopAt);
    return;
  }
  if (type === 'string') {
    addJsonBytes(walk, jsonStringByteLength(value as string), stopAt);
    return;
  }
  if (type === 'number') {
    const numberValue = value as number;
    addJsonBytes(walk, Number.isFinite(numberValue) ? String(numberValue).length : 4, stopAt);
    return;
  }
  if (type === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (Array.isArray(value)) {
    addJsonBytes(walk, 1, stopAt);
    const length = value.length;
    for (let index = 0; index < length; index += 1) {
      if (walk.exceeded) return;
      if (index > 0) addJsonBytes(walk, 1, stopAt);
      if (walk.exceeded) return;
      const prepared = prepareJsonValue(value[index], String(index));
      if (!prepared.serializable) {
        addJsonBytes(walk, 4, stopAt);
        continue;
      }
      writeJsonValue(prepared.value, walk, stopAt);
    }
    addJsonBytes(walk, 1, stopAt);
    return;
  }

  addJsonBytes(walk, 1, stopAt);
  let firstProperty = true;
  for (const propertyKey of Object.keys(value as Record<string, unknown>)) {
    if (walk.exceeded) return;
    const prepared = prepareJsonValue((value as Record<string, unknown>)[propertyKey], propertyKey);
    if (!prepared.serializable) continue;
    if (!firstProperty) addJsonBytes(walk, 1, stopAt);
    firstProperty = false;
    addJsonBytes(walk, jsonStringByteLength(propertyKey) + 1, stopAt);
    writeJsonValue(prepared.value, walk, stopAt);
  }
  addJsonBytes(walk, 1, stopAt);
}

function walkJsonByteLength(value: unknown, stopAt: number): JsonByteLengthWalk {
  const walk: JsonByteLengthWalk = { bytes: 0, exceeded: false };
  const prepared = prepareJsonValue(value, '');
  if (prepared.serializable) writeJsonValue(prepared.value, walk, stopAt);
  return walk;
}

export function securityAgentAuditReportSerializedByteLength(
  report: SecurityAgentAuditReport | SecurityAgentAuditReportSummary
): number {
  return walkJsonByteLength(report, Number.POSITIVE_INFINITY).bytes;
}

export function assertSecurityAgentAuditReportSerializedByteBudget(
  report: SecurityAgentAuditReport | SecurityAgentAuditReportSummary
): void {
  const walk = walkJsonByteLength(report, SECURITY_AGENT_AUDIT_REPORT_MAX_SERIALIZED_BYTES);
  if (walk.exceeded) {
    throw new SecurityAgentAuditReportQueryError(
      'Report serialized size exceeds v1 tested budget',
      'budget'
    );
  }
}

function buildFindingSection(
  findingId: string,
  rows: AuditReportRow[],
  reportParams: {
    dataThrough: string;
    isRequestingUserKiloAdmin: boolean;
  },
  cutoffState: AuditReportFindingCutoffState | undefined,
  currentFindingSnapshot: Record<string, unknown> | undefined
): SecurityFindingAuditSection {
  rows.sort(
    (left, right) =>
      left.effective_at.localeCompare(right.effective_at) || left.id.localeCompare(right.id)
  );
  const latestSnapshot = latestFindingSnapshot(rows);
  const descriptiveSnapshot = mergeSnapshotFallback(latestSnapshot, currentFindingSnapshot);
  const evidenceSnapshot = withRecordedTimelineEvidence(rows, latestSnapshot);
  const stateSnapshot = cutoffState?.snapshot ?? evidenceSnapshot ?? currentFindingSnapshot ?? null;
  const events = rows.map(row => buildReportEvent(row, reportParams.isRequestingUserKiloAdmin));
  const deleted = cutoffState
    ? cutoffState.deleted
    : rows.some(row => row.action === SecurityAuditLogAction.FindingDeleted);
  const legacySupplemental = rows.some(row => isLegacySupplementalRow(row));

  return {
    findingId,
    source: stringFromSnapshot(descriptiveSnapshot, 'source'),
    sourceId: stringFromSnapshot(descriptiveSnapshot, 'source_id'),
    repository: stringFromSnapshot(descriptiveSnapshot, 'repo_full_name'),
    title: stringFromSnapshot(descriptiveSnapshot, 'title') ?? `Security Finding ${findingId}`,
    severity: severityFromSnapshot(descriptiveSnapshot),
    status: stringFromSnapshot(stateSnapshot, 'status'),
    packageName: stringFromSnapshot(descriptiveSnapshot, 'package_name'),
    packageEcosystem: stringFromSnapshot(descriptiveSnapshot, 'package_ecosystem'),
    manifestPath: stringFromSnapshot(descriptiveSnapshot, 'manifest_path'),
    patchedVersion: stringFromSnapshot(descriptiveSnapshot, 'patched_version'),
    ghsaId: stringFromSnapshot(descriptiveSnapshot, 'ghsa_id'),
    cveId: stringFromSnapshot(descriptiveSnapshot, 'cve_id'),
    cweIds: stringArrayFromSnapshot(descriptiveSnapshot, 'cwe_ids'),
    cvssScore: cvssFromSnapshot(descriptiveSnapshot),
    dependabotUrl: safeUrl(stringFromSnapshot(descriptiveSnapshot, 'dependabot_html_url')),
    firstDetectedAt:
      stringFromSnapshot(evidenceSnapshot, 'first_detected_at') ??
      stringFromSnapshot(descriptiveSnapshot, 'first_detected_at'),
    canonicalFindingId: stringFromSnapshot(stateSnapshot, 'canonical_finding_id'),
    deleted,
    sla: buildSlaEvidence(stateSnapshot, reportParams.dataThrough, deleted),
    events,
    hasLegacySupplementalActivity: legacySupplemental,
  };
}

function buildReportEvent(
  row: AuditReportRow,
  isRequestingUserKiloAdmin: boolean
): SecurityAgentAuditReportEvent {
  const evidenceFields = ACTION_EVIDENCE_FIELDS[row.action] ?? EMPTY_EVIDENCE_FIELDS;
  return {
    id: row.id,
    action: row.action,
    label: ACTION_LABELS[row.action] ?? row.action,
    occurredAt: new Date(row.effective_at).toISOString(),
    sourceOccurredAt: row.source_occurred_at
      ? new Date(row.source_occurred_at).toISOString()
      : null,
    recordedAt: new Date(row.created_at).toISOString(),
    actor: buildReportActor(row, isRequestingUserKiloAdmin),
    beforeState: selectReportEvidence(row.before_state, evidenceFields.beforeState),
    afterState: selectReportEvidence(row.after_state, evidenceFields.afterState),
    metadata: selectReportEvidence(row.metadata, evidenceFields.metadata),
    legacySupplemental: isLegacySupplementalRow(row),
  };
}

function buildReportActor(
  row: Pick<AuditReportRow, 'actor_id' | 'actor_name' | 'actor_type'>,
  isRequestingUserKiloAdmin: boolean
): SecurityAgentAuditReportActor {
  if (row.actor_type === SecurityAuditLogActorType.System) {
    return { type: 'system', displayName: 'Kilo system', masked: false };
  }

  const hasPersistedIdentity = Boolean(row.actor_id || row.actor_name);
  if (row.actor_type === null && !hasPersistedIdentity) {
    return { type: 'system', displayName: 'Kilo system', masked: false };
  }

  if (
    !isRequestingUserKiloAdmin &&
    (row.actor_type === SecurityAuditLogActorType.KiloAdmin || row.actor_type === null)
  ) {
    const maskedKind =
      row.actor_type === SecurityAuditLogActorType.KiloAdmin ? 'kilo_admin' : 'user';
    return {
      type: 'user',
      id: '00000000-0000-0000-0000-000000000000',
      displayName: maskedKind === 'kilo_admin' ? 'Kilo Admin' : 'Masked user',
      masked: true,
      maskedKind,
    };
  }

  return {
    type: 'user',
    id: row.actor_id,
    displayName: row.actor_name ?? (row.actor_id ? 'Kilo user' : 'Unknown user'),
    masked: false,
  };
}

function latestFindingSnapshot(rows: AuditReportRow[]): Record<string, unknown> | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const snapshot = rows[index].finding_snapshot;
    if (snapshot) return snapshot;
  }
  return null;
}

function mergeSnapshotFallback(
  recordedSnapshot: Record<string, unknown> | null,
  currentSnapshot: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  if (!recordedSnapshot) return currentSnapshot ?? null;
  if (!currentSnapshot) return recordedSnapshot;
  return { ...currentSnapshot, ...recordedSnapshot };
}

function withRecordedTimelineEvidence(
  rows: AuditReportRow[],
  latestSnapshot: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!latestSnapshot) return null;

  const evidenceSnapshot = { ...latestSnapshot };
  for (const key of ['first_detected_at', 'sla_due_at'] as const) {
    if (Object.hasOwn(evidenceSnapshot, key)) continue;

    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const snapshot = rows[index].finding_snapshot;
      if (!snapshot || !Object.hasOwn(snapshot, key)) continue;
      evidenceSnapshot[key] = snapshot[key];
      break;
    }
  }
  return evidenceSnapshot;
}

function getRowFindingId(row: AuditReportRow): string | null {
  if (row.finding_id) return row.finding_id;
  if (row.resource_type === 'security_finding' && UUID_PATTERN.test(row.resource_id)) {
    return row.resource_id;
  }
  return null;
}

function isLegacySupplementalRow(row: AuditReportRow): boolean {
  return !row.occurred_at || !row.finding_id;
}

function buildSlaEvidence(
  snapshot: Record<string, unknown> | null,
  dataThrough: string,
  deleted: boolean
): SecurityAgentAuditSlaEvidence {
  const deadline = stringFromSnapshot(snapshot, 'sla_due_at');
  if (!deadline) return { status: 'unknown', deadline: null, reason: 'missing_recorded_deadline' };

  const deadlineMs = Date.parse(deadline);
  if (Number.isNaN(deadlineMs)) {
    return { status: 'unknown', deadline, reason: 'invalid_recorded_deadline' };
  }

  const status = stringFromSnapshot(snapshot, 'status');
  const canonicalFindingId = stringFromSnapshot(snapshot, 'canonical_finding_id');
  if (status === 'ignored' || canonicalFindingId) {
    return { status: 'unknown', deadline, reason: 'ignored_or_superseded_without_terminal_time' };
  }

  const fixedAt = stringFromSnapshot(snapshot, 'fixed_at');
  if (fixedAt) {
    const fixedAtMs = Date.parse(fixedAt);
    if (Number.isNaN(fixedAtMs)) {
      return { status: 'unknown', deadline, reason: 'invalid_terminal_timestamp' };
    }
    return {
      status: fixedAtMs < deadlineMs ? 'terminal_met' : 'terminal_missed',
      deadline,
      terminalAt: fixedAt,
    };
  }

  if (deleted) {
    return { status: 'unknown', deadline, reason: 'deleted_without_terminal_timestamp' };
  }
  if (status === 'fixed') {
    return { status: 'unknown', deadline, reason: 'missing_terminal_timestamp' };
  }
  if (status !== 'open') {
    return { status: 'unknown', deadline, reason: 'missing_open_status_evidence' };
  }

  const cutoffMs = Date.parse(dataThrough);
  if (Number.isNaN(cutoffMs)) {
    return { status: 'unknown', deadline, reason: 'invalid_report_cutoff' };
  }

  return {
    status: cutoffMs < deadlineMs ? 'open_within_deadline' : 'open_past_deadline',
    deadline,
    terminalAt: null,
  };
}

function severityFromSnapshot(
  snapshot: Record<string, unknown> | null
): SecuritySeverity | 'unknown' {
  const severity = stringFromSnapshot(snapshot, 'severity');
  return severity !== null && isSecuritySeverity(severity) ? severity : 'unknown';
}

function stringFromSnapshot(snapshot: Record<string, unknown> | null, key: string): string | null {
  const value = snapshot?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function stringArrayFromSnapshot(snapshot: Record<string, unknown> | null, key: string): string[] {
  const value = snapshot?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function cvssFromSnapshot(snapshot: Record<string, unknown> | null): string | number | null {
  const value = snapshot?.cvss_score;
  if (typeof value === 'string' || typeof value === 'number') return value;
  return null;
}

function safeUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function selectReportEvidence(
  value: Record<string, unknown> | null,
  allowedFields: readonly string[]
): Record<string, unknown> | null {
  if (!value || allowedFields.length === 0) return null;

  const selected: Record<string, unknown> = {};
  for (const field of allowedFields) {
    if (
      !Object.prototype.propertyIsEnumerable.call(value, field) ||
      isDisallowedAuditJsonKey(field)
    ) {
      continue;
    }
    selected[field] = sanitizeJson(value[field]);
  }
  return Object.keys(selected).length > 0 ? selected : null;
}

function sanitizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => sanitizeJson(item));
  if (value && typeof value === 'object') {
    const sanitized: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (isDisallowedAuditJsonKey(key)) continue;
      sanitized[key] = sanitizeJson(child);
    }
    return sanitized;
  }
  return value;
}

function parseUtcDateOnly(value: string): Date {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || formatUtcDate(date) !== value) {
    throw new Error('Report date must be a valid UTC calendar date');
  }
  return date;
}

function startOfUtcDay(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

function addUtcDays(value: Date, days: number): Date {
  const next = new Date(value);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function utcDayDiff(start: Date, end: Date): number {
  return Math.floor((end.getTime() - start.getTime()) / 86_400_000);
}

function formatUtcDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}
