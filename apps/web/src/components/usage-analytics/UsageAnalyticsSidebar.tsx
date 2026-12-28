'use client';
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
  deriveUsageScopeControls,
  type OrganizationSummary,
  type PersonalView,
} from './control-derivations';
import {
  ACCOUNT_FILTER_LABELS,
  COST_SOURCE_LABELS,
  DIMENSION_LABELS,
  PERIOD_LABELS,
  type AccountFilter,
  type CostSource,
  type Dimension,
  type FilterDirection,
  type Granularity,
  type PeriodOption,
} from './types';
import { type DateRange, type PersonalScope, type UsageCoverage, type UsageFilters } from './hooks';

type ActiveFilter = {
  dimension: Dimension;
  direction: FilterDirection;
  value: string;
};

export { PERSONAL_VIEW_ALL_USAGE, PERSONAL_VIEW_PERSONAL_ONLY } from './dashboard-state';
export {
  orgScopeLabelFor,
  personalViewLabelFor,
  resolvePersonalView,
  type OrganizationSummary,
  type PersonalView,
} from './control-derivations';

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
   * accounts, cost source, and filters. Other tabs, such
   * as compute charges, follow just the scope and period.
   */
  showUsageControls: boolean;
  /** Built usage history; undefined while loading, null when nothing is built. */
  coverage: UsageCoverage | null | undefined;

  /** Granularity of the report, reused by the filter value suggestions. */
  granularity: Granularity;

  // Accounts (organization-wide views only)
  /** False when the scope has no bot accounts to tell apart. */
  showAccountFilter: boolean;
  accountFilter: AccountFilter;
  onAccountFilterChange: (value: AccountFilter) => void;

  // Cost source
  costSource: CostSource;
  onCostSourceChange: (value: CostSource) => void;

  // Filters
  filters: UsageFilters;
  activeFilters: ActiveFilter[];
  onAddFilter: (dimension: Dimension, direction: FilterDirection, value: string) => void;
  onRemoveFilter: (filter: ActiveFilter) => void;
  onClearAllFilters: () => void;
  labelForDimensionValue: (dim: Dimension, value: string) => string;
};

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
  showAccountFilter,
  accountFilter,
  onAccountFilterChange,
  costSource,
  onCostSourceChange,
  filters,
  activeFilters,
  onAddFilter,
  onRemoveFilter,
  onClearAllFilters,
  labelForDimensionValue,
}: UsageAnalyticsSidebarProps) {
  const {
    showPersonalViewSelector,
    showOrgScopeSelector,
    resolvedPersonalView,
    personalViewLabel,
    orgScopeLabel,
    pageOrgLabel,
  } = deriveUsageScopeControls({
    context,
    personalView,
    organizations,
    orgScope,
    pageOrganizationId,
    pageOrganizationName,
    childOrganizations,
    canViewAllOrgUsers,
  });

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
            {showAccountFilter && (
              <Section title="Accounts">
                <Select
                  value={accountFilter}
                  onValueChange={v => onAccountFilterChange(v as AccountFilter)}
                >
                  <SelectTrigger className="w-full pointer-coarse:min-h-11" aria-label="Accounts">
                    <SelectValue>{ACCOUNT_FILTER_LABELS[accountFilter]}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(ACCOUNT_FILTER_LABELS) as AccountFilter[]).map(filter => (
                      <SelectItem key={filter} value={filter}>
                        {ACCOUNT_FILTER_LABELS[filter]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Section>
            )}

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
                  accountFilter={accountFilter}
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
