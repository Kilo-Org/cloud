'use client';
import { useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { X } from 'lucide-react';
import { FilterGeneratorPopover } from './FilterGeneratorPopover';
import { formatUtcDateTime } from './format';
import { ORG_SCOPE_ALL_ORGS, ORG_SCOPE_SELF } from './useUsageDashboardState';
import { PERSONAL_VIEW_ALL_USAGE, PERSONAL_VIEW_PERSONAL_ONLY } from './dashboard-state';
import {
  COST_SOURCE_LABELS,
  DIMENSION_LABELS,
  GRANULARITY_LABELS,
  PERIOD_LABELS,
  metricLabelForCostSource,
  type CostSource,
  type Dimension,
  type FilterDirection,
  type Granularity,
  type MetricKey,
  type PeriodOption,
} from './types';
import { type DateRange, type PersonalScope, type UsageCoverage, type UsageFilters } from './hooks';

type ActiveFilter = {
  dimension: Dimension;
  direction: FilterDirection;
  value: string;
};

export type OrganizationSummary = {
  organizationId: string;
  organizationName: string;
};

export { PERSONAL_VIEW_ALL_USAGE, PERSONAL_VIEW_PERSONAL_ONLY } from './dashboard-state';

/**
 * Personal-scope selector value. Semantically it is one of:
 *   - `'personal-only'` — personal usage only (default)
 *   - `'all-usage'` — personal + all org memberships
 *   - any other string — treated as an organization id
 *
 * This is modeled as plain `string` because a `'personal-only' | 'all-usage' | string`
 * union collapses to `string` in TypeScript and adds no narrowing. Callers
 * should compare against the exported constants first and treat any other
 * value as an org id.
 */
export type PersonalView = string;

/**
 * Clamp a personal-view selection to an option the caller can actually pick.
 * Unknown organization ids (for example from a stale or hand-edited deep link)
 * fall back to personal-only so the selector label and scoped queries match.
 */
export function resolvePersonalView(
  personalView: PersonalView,
  organizations: readonly OrganizationSummary[]
): PersonalView {
  if (personalView === PERSONAL_VIEW_PERSONAL_ONLY || personalView === PERSONAL_VIEW_ALL_USAGE) {
    return personalView;
  }
  return organizations.some(o => o.organizationId === personalView)
    ? personalView
    : PERSONAL_VIEW_PERSONAL_ONLY;
}

export type ViewAs = 'self' | 'org-wide';

export type UsageAnalyticsSidebarProps = {
  context: 'personal' | 'organization';
  organizationId: string | null;
  /** Multi-org aggregate scope (parent + children) for value-suggestion queries. */
  organizationIds: string[] | null;
  dateRange: DateRange;
  personalScope: PersonalScope;

  // Scope (personal only)
  personalView: PersonalView;
  onPersonalViewChange: (value: PersonalView) => void;
  organizations: OrganizationSummary[];

  // Scope (org context, role-gated)
  viewAs: ViewAs;
  /**
   * Org-context scope selection: `'self'`, `'all-orgs'`, or an organization id.
   */
  orgScope: string;
  onOrgScopeChange: (value: string) => void;
  /** The org whose usage page this is (the parent, when it has children). */
  pageOrganizationId: string | null;
  pageOrganizationName: string | null;
  /** Direct child orgs, when the page org is a parent. */
  childOrganizations: OrganizationSummary[];
  /** True when the page org has at least one child org. */
  isParentOrg: boolean;
  /**
   * Whether the caller's role lets them view org-wide usage. Drives the
   * visibility of the org-context Scope selector.
   */
  canViewAllOrgUsers: boolean;
  /**
   * Whether the current effective view includes data from multiple users.
   * Drives the `user` dimension's appearance in groupBy and the filter popover.
   * Becomes false when the caller is seeing only their own usage.
   */
  isOrgWideView: boolean;

  // Period
  period: PeriodOption;
  onPeriodChange: (value: PeriodOption) => void;
  /**
   * Whether to show the controls that only shape usage data: coverage,
   * granularity, cost source, metric, dimension, and filters. Other tabs, such
   * as compute charges, follow just the scope and period.
   */
  showUsageControls: boolean;
  /** Built usage history; undefined while loading, null when nothing is built. */
  coverage: UsageCoverage | null | undefined;

  // Granularity
  granularity: Granularity;
  onGranularityChange: (value: Granularity) => void;
  granularityOptions: Granularity[];

  // Cost source
  costSource: CostSource;
  onCostSourceChange: (value: CostSource) => void;

  // Trends controls
  chartMetric: MetricKey;
  onChartMetricChange: (value: MetricKey) => void;
  metricOptions: MetricKey[];
  groupBy: Dimension | 'none';
  onGroupByChange: (value: Dimension | 'none') => void;

  // Filters
  filters: UsageFilters;
  activeFilters: ActiveFilter[];
  onAddFilter: (dimension: Dimension, direction: FilterDirection, value: string) => void;
  onRemoveFilter: (filter: ActiveFilter) => void;
  onClearAllFilters: () => void;
  labelForDimensionValue: (dim: Dimension, value: string) => string;
};

export function personalViewLabelFor(
  personalView: PersonalView,
  organizations: readonly OrganizationSummary[]
): string {
  const resolved = resolvePersonalView(personalView, organizations);
  if (resolved === PERSONAL_VIEW_PERSONAL_ONLY) return 'Personal';
  if (resolved === PERSONAL_VIEW_ALL_USAGE) return 'All Usage';
  return organizations.find(o => o.organizationId === resolved)?.organizationName ?? 'Organization';
}

export function orgScopeLabelFor({
  orgScope,
  pageOrganizationId,
  pageOrganizationName,
  childOrganizations,
}: {
  orgScope: string;
  pageOrganizationId: string | null;
  pageOrganizationName: string | null;
  childOrganizations: readonly OrganizationSummary[];
}): string {
  const pageOrgLabel = pageOrganizationName ?? 'Organization';
  if (orgScope === ORG_SCOPE_SELF) return 'My Usage';
  if (orgScope === ORG_SCOPE_ALL_ORGS) return 'All Organizations';
  if (orgScope === pageOrganizationId) return pageOrgLabel;
  return (
    childOrganizations.find(o => o.organizationId === orgScope)?.organizationName ?? 'Organization'
  );
}

export function UsageAnalyticsSidebar({
  context,
  organizationId,
  organizationIds,
  dateRange,
  personalScope,
  personalView,
  onPersonalViewChange,
  organizations,
  viewAs,
  orgScope,
  onOrgScopeChange,
  pageOrganizationId,
  pageOrganizationName,
  childOrganizations,
  isParentOrg,
  canViewAllOrgUsers,
  isOrgWideView,
  period,
  onPeriodChange,
  showUsageControls,
  coverage,
  granularity,
  onGranularityChange,
  granularityOptions,
  costSource,
  onCostSourceChange,
  chartMetric,
  onChartMetricChange,
  metricOptions,
  groupBy,
  onGroupByChange,
  filters,
  activeFilters,
  onAddFilter,
  onRemoveFilter,
  onClearAllFilters,
  labelForDimensionValue,
}: UsageAnalyticsSidebarProps) {
  const isOrgContext = context === 'organization';
  const showPersonalViewSelector = context === 'personal' && organizations.length > 0;
  // The org-context Scope selector is only rendered on the organization usage
  // page and only when the caller may view org-wide usage.
  const showOrgScopeSelector = isOrgContext && canViewAllOrgUsers && !!pageOrganizationId;
  const pageOrgLabel = pageOrganizationName ?? 'Organization';
  const resolvedPersonalView = resolvePersonalView(personalView, organizations);

  const personalViewLabel = personalViewLabelFor(resolvedPersonalView, organizations);
  const orgScopeLabel = orgScopeLabelFor({
    orgScope,
    pageOrganizationId,
    pageOrganizationName,
    childOrganizations,
  });
  const groupByLabel = groupBy === 'none' ? 'Date' : DIMENSION_LABELS[groupBy];

  const groupByOptions: (Dimension | 'none')[] = useMemo(() => {
    const opts: (Dimension | 'none')[] = [
      'none',
      'feature',
      'model',
      'mode',
      'provider',
      'project',
    ];
    // Only surface the User dimension when the view actually spans users.
    if (isOrgWideView) opts.push('user');
    return opts;
  }, [isOrgWideView]);

  return (
    <aside className="bg-background flex h-full w-full flex-col overflow-y-auto">
      <div className="border-b px-4 py-3">
        <h2 className="text-sm font-semibold">Filters & Controls</h2>
        <p className="text-muted-foreground text-xs">Configure what the dashboard displays.</p>
      </div>

      <div className="flex flex-col gap-5 p-4 text-sm">
        {showPersonalViewSelector && (
          <Section title="Scope">
            <Select value={resolvedPersonalView} onValueChange={onPersonalViewChange}>
              <SelectTrigger className="w-full pointer-coarse:min-h-11" aria-label="Scope">
                <SelectValue>{personalViewLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={PERSONAL_VIEW_PERSONAL_ONLY}>Personal</SelectItem>
                {organizations.map(o => (
                  <SelectItem key={o.organizationId} value={o.organizationId}>
                    {o.organizationName}
                  </SelectItem>
                ))}
                <SelectItem value={PERSONAL_VIEW_ALL_USAGE}>All Usage</SelectItem>
              </SelectContent>
            </Select>
          </Section>
        )}

        {showOrgScopeSelector && pageOrganizationId && (
          <Section title="Scope">
            <Select value={orgScope} onValueChange={onOrgScopeChange}>
              <SelectTrigger className="w-full pointer-coarse:min-h-11" aria-label="Scope">
                <SelectValue>{orgScopeLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ORG_SCOPE_SELF}>My Usage</SelectItem>
                {isParentOrg && (
                  <SelectItem value={ORG_SCOPE_ALL_ORGS}>All Organizations</SelectItem>
                )}
                <SelectItem value={pageOrganizationId}>{pageOrgLabel}</SelectItem>
                {childOrganizations.map(child => (
                  <SelectItem key={child.organizationId} value={child.organizationId}>
                    {child.organizationName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Section>
        )}

        <Section title="Period">
          <Select value={period} onValueChange={v => onPeriodChange(v as PeriodOption)}>
            <SelectTrigger className="w-full pointer-coarse:min-h-11" aria-label="Period">
              <SelectValue>{PERIOD_LABELS[period]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(PERIOD_LABELS) as PeriodOption[]).map(p => (
                <SelectItem key={p} value={p}>
                  {PERIOD_LABELS[p]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {showUsageControls &&
            coverage &&
            Date.parse(coverage.endDate) < Date.parse(dateRange.endDate) && (
              <p className="text-muted-foreground text-xs">
                Usage after {formatUtcDateTime(coverage.endDate)} UTC may not appear yet.
              </p>
            )}
        </Section>

        {showUsageControls && (
          <>
            <Section title="Granularity">
              <Select
                value={granularity}
                onValueChange={v => onGranularityChange(v as Granularity)}
              >
                <SelectTrigger className="w-full pointer-coarse:min-h-11" aria-label="Granularity">
                  <SelectValue>{GRANULARITY_LABELS[granularity]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {granularityOptions.map(g => (
                    <SelectItem key={g} value={g}>
                      {GRANULARITY_LABELS[g]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Section>

            <Section title="Cost Basis">
              <Select value={costSource} onValueChange={v => onCostSourceChange(v as CostSource)}>
                <SelectTrigger className="w-full pointer-coarse:min-h-11" aria-label="Cost Basis">
                  <SelectValue>{COST_SOURCE_LABELS[costSource]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(COST_SOURCE_LABELS) as CostSource[]).map(source => (
                    <SelectItem key={source} value={source}>
                      {COST_SOURCE_LABELS[source]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Section>

            <Section title="Trends">
              <div className="flex flex-col gap-2">
                <LabeledRow label="Trend Metric">
                  <Select
                    value={chartMetric}
                    onValueChange={v => onChartMetricChange(v as MetricKey)}
                  >
                    <SelectTrigger
                      className="w-full pointer-coarse:min-h-11"
                      aria-label="Trend Metric"
                    >
                      <SelectValue>{metricLabelForCostSource(chartMetric, costSource)}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {metricOptions.map(o => (
                        <SelectItem key={o} value={o}>
                          {metricLabelForCostSource(o, costSource)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </LabeledRow>
                <LabeledRow label="Group By">
                  <Select
                    value={groupBy}
                    onValueChange={v => onGroupByChange(v as Dimension | 'none')}
                  >
                    <SelectTrigger className="w-full pointer-coarse:min-h-11" aria-label="Group By">
                      <SelectValue>{groupByLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {groupByOptions.map(o => (
                        <SelectItem key={o} value={o}>
                          {o === 'none' ? 'Date' : DIMENSION_LABELS[o]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </LabeledRow>
              </div>
            </Section>

            <Section
              title="Filters"
              trailing={
                activeFilters.length > 0 ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs pointer-coarse:min-h-11 pointer-coarse:px-3"
                    onClick={onClearAllFilters}
                  >
                    Clear all
                  </Button>
                ) : null
              }
            >
              <div className="flex flex-col gap-2">
                <FilterGeneratorPopover
                  organizationId={organizationId}
                  organizationIds={organizationIds}
                  dateRange={dateRange}
                  personalScope={personalScope}
                  viewAs={viewAs}
                  canFilterByUser={isOrgWideView}
                  activeFilters={filters}
                  onAdd={onAddFilter}
                  labelForDimensionValue={labelForDimensionValue}
                  metric="cost"
                  costSource={costSource}
                  granularity={granularity}
                />
                {activeFilters.length === 0 ? (
                  <p className="text-muted-foreground text-xs">No filters applied.</p>
                ) : (
                  <ul className="flex flex-col gap-1">
                    {activeFilters.map(f => (
                      <li
                        key={`${f.dimension}-${f.direction}-${f.value}`}
                        className="flex items-center gap-1"
                      >
                        <Badge
                          variant={f.direction === 'exclude' ? 'destructive' : 'secondary'}
                          className="min-w-0 flex-1 justify-start gap-1"
                        >
                          <span className="shrink-0 text-[10px] uppercase opacity-70">
                            {f.direction === 'exclude' ? 'Not ' : ''}
                            {DIMENSION_LABELS[f.dimension]}
                          </span>
                          <span className="min-w-0 truncate">
                            {labelForDimensionValue(f.dimension, f.value)}
                          </span>
                        </Badge>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-6 w-6 shrink-0 p-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                          onClick={() => onRemoveFilter(f)}
                          aria-label={`Remove ${f.direction === 'exclude' ? 'excluded ' : ''}${DIMENSION_LABELS[f.dimension]} filter ${labelForDimensionValue(f.dimension, f.value)}`}
                        >
                          <X className="h-3 w-3" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Section>
          </>
        )}
      </div>
    </aside>
  );
}

function Section({
  title,
  trailing,
  children,
}: {
  title: string;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <h3 className="text-muted-foreground text-xs font-semibold tracking-wide uppercase">
          {title}
        </h3>
        {trailing}
      </div>
      {children}
    </div>
  );
}

function LabeledRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-muted-foreground text-xs">{label}</span>
      {children}
    </label>
  );
}
