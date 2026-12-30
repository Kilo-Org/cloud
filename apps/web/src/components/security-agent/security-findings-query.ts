import {
  parseSecurityFindingFilters,
  SORT_OPTIONS,
  type SecurityFindingFilters,
  type SecurityFindingSortBy,
  type SecurityFindingStatusFilter,
  type SecurityOutcomeFilter,
  type SecuritySeverityFilter,
} from '@kilocode/app-shared/security-agent';

export const SECURITY_FINDINGS_PAGE_SIZE = 10;

export type SecurityFindingsSearchParams = {
  get(name: string): string | null;
};

export type SecurityFindingsRouteState = {
  filters: SecurityFindingFilters;
  findingIdParam: string | undefined;
};

export type SecurityFindingsListInput = {
  status?: Exclude<SecurityFindingStatusFilter, 'all'>;
  severity?: Exclude<SecuritySeverityFilter, 'all'>;
  outcomeFilter?: SecurityOutcomeFilter;
  overdue?: boolean;
  sortBy: SecurityFindingSortBy;
  repoFullName?: string;
  limit: number;
  offset: number;
};

export function parseSecurityFindingsRouteState(
  searchParams: SecurityFindingsSearchParams
): SecurityFindingsRouteState {
  const overdueParam = searchParams.get('overdue') ?? undefined;
  const rawSortBy = searchParams.get('sortBy');
  const validRawSortBy =
    rawSortBy && (SORT_OPTIONS as readonly string[]).includes(rawSortBy)
      ? (rawSortBy as SecurityFindingSortBy)
      : undefined;
  return {
    filters: parseSecurityFindingFilters({
      status: searchParams.get('status') ?? undefined,
      severity: searchParams.get('severity') ?? undefined,
      outcomeFilter: searchParams.get('outcomeFilter') ?? undefined,
      repoFullName: searchParams.get('repoFullName') ?? undefined,
      sortBy: validRawSortBy ?? (overdueParam === 'true' ? 'sla_due_at_asc' : undefined),
      overdue: overdueParam,
    }),
    findingIdParam: searchParams.get('findingId') ?? undefined,
  };
}

/**
 * Whether the requested list needs the resolved SLA configuration before it
 * can be fetched: the overdue filter and the SLA due-date sort depend on
 * whether SLA tracking is enabled.
 */
export function hasSlaOnlySecurityFindingFilter(filters: SecurityFindingFilters): boolean {
  return filters.overdue === true || filters.sortBy === 'sla_due_at_asc';
}

export function buildSecurityFindingsListInput({
  filters,
  slaEnabled,
  page,
}: {
  filters: SecurityFindingFilters;
  slaEnabled: boolean;
  page: number;
}): SecurityFindingsListInput {
  return {
    status: filters.status === 'all' ? undefined : filters.status,
    severity: filters.severity === 'all' ? undefined : filters.severity,
    outcomeFilter: filters.outcome === 'all' ? undefined : filters.outcome,
    overdue: slaEnabled ? filters.overdue : undefined,
    sortBy: slaEnabled || filters.sortBy !== 'sla_due_at_asc' ? filters.sortBy : 'severity_desc',
    repoFullName: filters.repoFullName ?? undefined,
    limit: SECURITY_FINDINGS_PAGE_SIZE,
    offset: (page - 1) * SECURITY_FINDINGS_PAGE_SIZE,
  };
}
