import * as z from 'zod';

export const SecuritySeverity = {
  CRITICAL: 'critical',
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
} as const;

export type SecuritySeverity = (typeof SecuritySeverity)[keyof typeof SecuritySeverity];

export const SECURITY_SEVERITIES = [
  SecuritySeverity.CRITICAL,
  SecuritySeverity.HIGH,
  SecuritySeverity.MEDIUM,
  SecuritySeverity.LOW,
] as const;

export function isSecuritySeverity(value: string): value is SecuritySeverity {
  return (SECURITY_SEVERITIES as readonly string[]).includes(value);
}

export const SecuritySeveritySchema = z.enum(SECURITY_SEVERITIES);

export const SecurityAutomationMinSeverity = {
  CRITICAL: SecuritySeverity.CRITICAL,
  HIGH: SecuritySeverity.HIGH,
  MEDIUM: SecuritySeverity.MEDIUM,
  ALL: 'all',
} as const;

export type SecurityAutomationMinSeverity =
  (typeof SecurityAutomationMinSeverity)[keyof typeof SecurityAutomationMinSeverity];

export const SECURITY_AUTOMATION_MIN_SEVERITIES = [
  SecurityAutomationMinSeverity.CRITICAL,
  SecurityAutomationMinSeverity.HIGH,
  SecurityAutomationMinSeverity.MEDIUM,
  SecurityAutomationMinSeverity.ALL,
] as const;

export const DEFAULT_SECURITY_AUTOMATION_MIN_SEVERITY: SecurityAutomationMinSeverity = 'high';

export const SecurityAutomationMinSeveritySchema = z.enum(SECURITY_AUTOMATION_MIN_SEVERITIES);

export const DependabotAlertState = {
  OPEN: 'open',
  FIXED: 'fixed',
  DISMISSED: 'dismissed',
  AUTO_DISMISSED: 'auto_dismissed',
} as const;

export type DependabotAlertState = (typeof DependabotAlertState)[keyof typeof DependabotAlertState];

export const DEPENDABOT_ALERT_STATES = [
  DependabotAlertState.OPEN,
  DependabotAlertState.FIXED,
  DependabotAlertState.DISMISSED,
  DependabotAlertState.AUTO_DISMISSED,
] as const;

export const SecurityFindingStatus = {
  OPEN: 'open',
  FIXED: 'fixed',
  IGNORED: 'ignored',
} as const;

export type SecurityFindingStatus =
  (typeof SecurityFindingStatus)[keyof typeof SecurityFindingStatus];

export const SECURITY_FINDING_STATUSES = [
  SecurityFindingStatus.OPEN,
  SecurityFindingStatus.FIXED,
  SecurityFindingStatus.IGNORED,
  'closed',
] as const;

export const SECURITY_FINDING_DB_STATUSES = [
  SecurityFindingStatus.OPEN,
  SecurityFindingStatus.FIXED,
  SecurityFindingStatus.IGNORED,
] as const;

export function isSecurityFindingDbStatus(value: string): value is SecurityFindingStatus {
  return (SECURITY_FINDING_DB_STATUSES as readonly string[]).includes(value);
}

export function mapDependabotAlertStateToFindingStatus(
  state: DependabotAlertState
): SecurityFindingStatus {
  switch (state) {
    case DependabotAlertState.OPEN:
      return SecurityFindingStatus.OPEN;
    case DependabotAlertState.FIXED:
      return SecurityFindingStatus.FIXED;
    case DependabotAlertState.DISMISSED:
    case DependabotAlertState.AUTO_DISMISSED:
      return SecurityFindingStatus.IGNORED;
  }
}

export const STATUS_FILTERS = ['all', ...SECURITY_FINDING_STATUSES] as const;
export const SEVERITY_FILTERS = ['all', ...SECURITY_SEVERITIES] as const;
export const OUTCOME_FILTERS = [
  'all',
  'not_analyzed',
  'analyzing',
  'failed',
  'exploitable',
  'not_exploitable',
  'safe_to_dismiss',
  'needs_review',
  'triage_complete',
  'fixed',
  'dismissed',
] as const;
export const SORT_OPTIONS = ['severity_desc', 'severity_asc', 'sla_due_at_asc'] as const;
export const STATUS_IMPLYING_OUTCOMES: ReadonlySet<SecurityOutcomeFilter> = new Set([
  'exploitable',
  'not_exploitable',
  'safe_to_dismiss',
  'needs_review',
  'triage_complete',
  'fixed',
  'dismissed',
]);

export function isStatusImplyingOutcome(outcome: string | undefined): boolean {
  return outcome !== undefined && STATUS_IMPLYING_OUTCOMES.has(outcome as SecurityOutcomeFilter);
}

export type SecurityFindingStatusFilter = (typeof STATUS_FILTERS)[number];
export type SecuritySeverityFilter = (typeof SEVERITY_FILTERS)[number];
export type SecurityOutcomeFilter = (typeof OUTCOME_FILTERS)[number];
export type SecurityFindingSortBy = (typeof SORT_OPTIONS)[number];

export type SecurityFindingFilters = {
  status: SecurityFindingStatusFilter;
  severity: SecuritySeverityFilter;
  outcome: SecurityOutcomeFilter;
  repoFullName: string | null;
  sortBy: SecurityFindingSortBy;
  overdue?: boolean | undefined;
};

export const DEFAULT_SECURITY_FINDING_FILTERS: SecurityFindingFilters = {
  status: 'open',
  severity: 'all',
  outcome: 'all',
  repoFullName: null,
  sortBy: 'severity_desc',
};

const SECURITY_FINDINGS_PAGE_SIZE = 50;

// Structural shape of the `securityAgent.listFindings` tRPC input — the
// personal and org procedures share these filter fields (the org variant
// just adds organizationId, applied by the hook layer). Matches
// apps/web/src/lib/security-agent/core/schemas.ts' ListFindingsInputSchema:
// 'all' is a UI-only sentinel this module never sends for status/severity,
// so those two fields exclude it while outcomeFilter (whose schema does
// accept 'all') keeps the full union.
export type SecurityFindingQuery = {
  sortBy: SecurityFindingSortBy;
  limit: number;
  offset: number;
  status?: Exclude<SecurityFindingStatusFilter, 'all'>;
  severity?: Exclude<SecuritySeverityFilter, 'all'>;
  outcomeFilter?: SecurityOutcomeFilter;
  repoFullName?: string;
  overdue?: boolean;
};

// Every filter key on `SecurityFindingQuery` that narrows the returned list to
// a subset of its scope. The `satisfies` clause makes a new query filter key a
// compile error until it is classified here, so a consumer deciding whether a
// cached list enumerates its whole scope cannot silently treat a filtered
// query as complete.
const SECURITY_FINDING_NARROWING_KEY_MAP = {
  status: true,
  severity: true,
  outcomeFilter: true,
  repoFullName: true,
  overdue: true,
} as const satisfies Record<
  Exclude<keyof SecurityFindingQuery, 'sortBy' | 'limit' | 'offset'>,
  true
>;

type SecurityFindingNarrowingKey = keyof typeof SECURITY_FINDING_NARROWING_KEY_MAP;

export const SECURITY_FINDING_NARROWING_KEYS: readonly SecurityFindingNarrowingKey[] = Object.keys(
  SECURITY_FINDING_NARROWING_KEY_MAP
) as SecurityFindingNarrowingKey[];

export function getNextSecurityFindingsOffset(
  initialOffset: number,
  loadedCount: number,
  totalCount: number
): number | undefined {
  // A page with no rows is evidence of no progress, not of rows remaining: the
  // backend count can disagree with the rows a page returns (a finding moves
  // between the count and the page read), so retrying the same offset would
  // loop. End the chain instead.
  if (loadedCount <= 0) {
    return undefined;
  }
  const nextOffset = initialOffset + loadedCount;
  return nextOffset < totalCount ? nextOffset : undefined;
}

export function selectSecurityFindingStatus(
  filters: SecurityFindingFilters,
  status: SecurityFindingStatusFilter
): SecurityFindingFilters {
  return {
    ...filters,
    status,
    outcome:
      status !== 'all' && STATUS_IMPLYING_OUTCOMES.has(filters.outcome) ? 'all' : filters.outcome,
  };
}

export function selectSecurityFindingOutcome(
  filters: SecurityFindingFilters,
  outcome: SecurityOutcomeFilter
): SecurityFindingFilters {
  return {
    ...filters,
    status: STATUS_IMPLYING_OUTCOMES.has(outcome) ? 'all' : filters.status,
    outcome,
  };
}

export function toSecurityFindingQuery(
  filters: SecurityFindingFilters,
  offset = 0
): SecurityFindingQuery {
  const query: SecurityFindingQuery = {
    sortBy: filters.sortBy,
    limit: SECURITY_FINDINGS_PAGE_SIZE,
    offset,
  };
  if (filters.status !== 'all' && !STATUS_IMPLYING_OUTCOMES.has(filters.outcome)) {
    query.status = filters.status;
  }
  if (filters.severity !== 'all') {
    query.severity = filters.severity;
  }
  if (filters.outcome !== 'all') {
    query.outcomeFilter = filters.outcome;
  }
  if (filters.repoFullName !== null) {
    query.repoFullName = filters.repoFullName;
  }
  if (filters.overdue !== undefined) {
    query.overdue = filters.overdue;
  }
  return query;
}

export type SecurityFindingRouteParams = Partial<
  Record<
    'status' | 'severity' | 'outcomeFilter' | 'repoFullName' | 'sortBy' | 'overdue',
    string | undefined
  >
>;

function pickOr<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fallback: T
): T {
  return (allowed as readonly string[]).includes(value ?? '') ? (value as T) : fallback;
}

// Parses route/query params — including the Dashboard's deep-link params
// (repoFullName, outcomeFilter, overdue) — into filter state. Unrecognized
// or malformed values fall back to the safe default rather than erroring,
// since these come from a URL a user could hand-edit or share.
export function parseSecurityFindingFilters(
  params: SecurityFindingRouteParams
): SecurityFindingFilters {
  const outcome = pickOr(
    params.outcomeFilter,
    OUTCOME_FILTERS,
    DEFAULT_SECURITY_FINDING_FILTERS.outcome
  );
  return {
    status: STATUS_IMPLYING_OUTCOMES.has(outcome)
      ? 'all'
      : pickOr(params.status, STATUS_FILTERS, DEFAULT_SECURITY_FINDING_FILTERS.status),
    severity: pickOr(params.severity, SEVERITY_FILTERS, DEFAULT_SECURITY_FINDING_FILTERS.severity),
    outcome,
    repoFullName: params.repoFullName ?? null,
    sortBy: pickOr(params.sortBy, SORT_OPTIONS, DEFAULT_SECURITY_FINDING_FILTERS.sortBy),
    overdue: params.overdue === 'true' ? true : undefined,
  };
}

// Default-open alone (the screen's initial state) is not an "active" user
// filter — only a change away from the default counts, so the UI can show
// a filter-reset affordance solely when it would actually change results.
export function hasActiveSecurityFindingFilters(filters: SecurityFindingFilters): boolean {
  return (
    filters.status !== DEFAULT_SECURITY_FINDING_FILTERS.status ||
    filters.severity !== DEFAULT_SECURITY_FINDING_FILTERS.severity ||
    filters.outcome !== DEFAULT_SECURITY_FINDING_FILTERS.outcome ||
    filters.repoFullName !== DEFAULT_SECURITY_FINDING_FILTERS.repoFullName ||
    filters.sortBy !== DEFAULT_SECURITY_FINDING_FILTERS.sortBy ||
    Boolean(filters.overdue)
  );
}

// Inverse of `parseSecurityFindingFilters` for the values a route carries. A
// value that equals the parse fallback is emitted as `undefined` so applying a
// filter set overwrites every key and a cleared set leaves no stale param
// behind. `status` stays out when the selected outcome already implies it,
// the same rule `toSecurityFindingQuery` follows, so a round trip through the
// route cannot flip the status the reader picked.
export function toSecurityFindingParams(
  filters: SecurityFindingFilters
): SecurityFindingRouteParams {
  const statusImpliedByOutcome = STATUS_IMPLYING_OUTCOMES.has(filters.outcome);
  return {
    status:
      filters.status !== DEFAULT_SECURITY_FINDING_FILTERS.status && !statusImpliedByOutcome
        ? filters.status
        : undefined,
    severity: filters.severity !== 'all' ? filters.severity : undefined,
    outcomeFilter: filters.outcome !== 'all' ? filters.outcome : undefined,
    repoFullName: filters.repoFullName ?? undefined,
    sortBy: filters.sortBy !== DEFAULT_SECURITY_FINDING_FILTERS.sortBy ? filters.sortBy : undefined,
    overdue: filters.overdue ? 'true' : undefined,
  };
}
