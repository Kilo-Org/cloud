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
import { SlidersHorizontal, X } from 'lucide-react';
import { FilterGeneratorPopover } from './FilterGeneratorPopover';
import { formatUtcDateTime } from './format';
import { ORG_SCOPE_ALL_ORGS, ORG_SCOPE_SELF } from './useUsageDashboardState';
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
import {
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  orgScopeLabelFor,
  personalViewLabelFor,
  resolvePersonalView,
  type UsageAnalyticsSidebarProps,
} from './UsageAnalyticsSidebar';

type ActiveFilter = {
  dimension: Dimension;
  direction: FilterDirection;
  value: string;
};

const CONTROL_TRIGGER_CLASS = 'pointer-coarse:min-h-11 w-full';

/**
 * Desktop (`lg+`) single-row filter toolbar. It replaces the permanent w-80
 * sub-sidebar rail and keeps every control visible beside the main workspace.
 */
export function UsageAnalyticsToolbar({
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
  const showOrgScopeSelector = isOrgContext && canViewAllOrgUsers && !!pageOrganizationId;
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
    if (isOrgWideView) opts.push('user');
    return opts;
  }, [isOrgWideView]);

  return (
    <section
      aria-label="Usage filters"
      className="bg-card border-border hidden rounded-xl border p-3 lg:block"
      data-slot="usage-analytics-toolbar"
    >
      <div className="flex flex-wrap items-end gap-3">
        {showPersonalViewSelector && (
          <ToolbarField id="usage-toolbar-personal-scope" label="Scope">
            <Select value={resolvedPersonalView} onValueChange={onPersonalViewChange}>
              <SelectTrigger id="usage-toolbar-personal-scope" className={CONTROL_TRIGGER_CLASS}>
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
          </ToolbarField>
        )}

        {showOrgScopeSelector && pageOrganizationId && (
          <ToolbarField id="usage-toolbar-org-scope" label="Scope">
            <Select value={orgScope} onValueChange={onOrgScopeChange}>
              <SelectTrigger id="usage-toolbar-org-scope" className={CONTROL_TRIGGER_CLASS}>
                <SelectValue>{orgScopeLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ORG_SCOPE_SELF}>My Usage</SelectItem>
                {isParentOrg && (
                  <SelectItem value={ORG_SCOPE_ALL_ORGS}>All Organizations</SelectItem>
                )}
                <SelectItem value={pageOrganizationId}>
                  {pageOrganizationName ?? 'Organization'}
                </SelectItem>
                {childOrganizations.map(child => (
                  <SelectItem key={child.organizationId} value={child.organizationId}>
                    {child.organizationName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </ToolbarField>
        )}

        <ToolbarField id="usage-toolbar-period" label="Period">
          <Select value={period} onValueChange={v => onPeriodChange(v as PeriodOption)}>
            <SelectTrigger id="usage-toolbar-period" className={CONTROL_TRIGGER_CLASS}>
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
        </ToolbarField>

        {showUsageControls && (
          <>
            <ToolbarField id="usage-toolbar-granularity" label="Granularity">
              <Select
                value={granularity}
                onValueChange={v => onGranularityChange(v as Granularity)}
              >
                <SelectTrigger id="usage-toolbar-granularity" className={CONTROL_TRIGGER_CLASS}>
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
            </ToolbarField>

            <ToolbarField id="usage-toolbar-cost-basis" label="Cost Basis">
              <Select value={costSource} onValueChange={v => onCostSourceChange(v as CostSource)}>
                <SelectTrigger id="usage-toolbar-cost-basis" className={CONTROL_TRIGGER_CLASS}>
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
            </ToolbarField>

            <ToolbarField id="usage-toolbar-trend-metric" label="Trend Metric">
              <Select value={chartMetric} onValueChange={v => onChartMetricChange(v as MetricKey)}>
                <SelectTrigger id="usage-toolbar-trend-metric" className={CONTROL_TRIGGER_CLASS}>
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
            </ToolbarField>

            <ToolbarField id="usage-toolbar-group-by" label="Group By">
              <Select value={groupBy} onValueChange={v => onGroupByChange(v as Dimension | 'none')}>
                <SelectTrigger id="usage-toolbar-group-by" className={CONTROL_TRIGGER_CLASS}>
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
            </ToolbarField>

            <div className="flex min-w-[150px] flex-1 flex-col gap-1">
              <span className="text-muted-foreground text-xs font-medium">Filters</span>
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
            </div>
          </>
        )}
      </div>

      {showUsageControls &&
        coverage &&
        Date.parse(coverage.endDate) < Date.parse(dateRange.endDate) && (
          <p className="text-muted-foreground mt-2 text-xs">
            Usage after {formatUtcDateTime(coverage.endDate)} UTC may not appear yet.
          </p>
        )}

      {showUsageControls && activeFilters.length > 0 && (
        <div
          className="border-border mt-3 flex flex-wrap items-center gap-1.5 border-t pt-3"
          role="group"
          aria-label="Active dimension filters"
        >
          <span className="text-muted-foreground mr-1 text-xs font-medium">Active filters</span>
          <ActiveFilterChips
            activeFilters={activeFilters}
            onRemoveFilter={onRemoveFilter}
            labelForDimensionValue={labelForDimensionValue}
          />
          <Button
            variant="ghost"
            size="sm"
            className="pointer-coarse:min-h-11 h-7 px-2 text-xs"
            onClick={onClearAllFilters}
          >
            Clear all
          </Button>
        </div>
      )}
    </section>
  );
}

/**
 * Narrow-viewport (`< lg`) filter summary bar. The `Filters` button opens the
 * existing Sheet drawer while the active selections remain visible as chips.
 */
export function UsageAnalyticsMobileFilterBar({
  context,
  personalView,
  organizations,
  orgScope,
  pageOrganizationId,
  pageOrganizationName,
  childOrganizations,
  canViewAllOrgUsers,
  period,
  showUsageControls,
  granularity,
  costSource,
  chartMetric,
  groupBy,
  activeFilters,
  onRemoveFilter,
  onClearAllFilters,
  labelForDimensionValue,
  onOpenFilters,
}: UsageAnalyticsSidebarProps & { onOpenFilters: () => void }) {
  const isOrgContext = context === 'organization';
  const showPersonalViewSelector = context === 'personal' && organizations.length > 0;
  const showOrgScopeSelector = isOrgContext && canViewAllOrgUsers && !!pageOrganizationId;
  const resolvedPersonalView = resolvePersonalView(personalView, organizations);

  const summaryChips: string[] = [];
  if (showPersonalViewSelector) {
    summaryChips.push(`Scope: ${personalViewLabelFor(resolvedPersonalView, organizations)}`);
  } else if (showOrgScopeSelector) {
    summaryChips.push(
      `Scope: ${orgScopeLabelFor({
        orgScope,
        pageOrganizationId,
        pageOrganizationName,
        childOrganizations,
      })}`
    );
  }
  summaryChips.push(`Period: ${PERIOD_LABELS[period]}`);
  if (showUsageControls) {
    summaryChips.push(`Granularity: ${GRANULARITY_LABELS[granularity]}`);
    summaryChips.push(`Cost Basis: ${COST_SOURCE_LABELS[costSource]}`);
    if (chartMetric !== 'cost') {
      summaryChips.push(`Trend Metric: ${metricLabelForCostSource(chartMetric, costSource)}`);
    }
    if (groupBy !== 'none') {
      summaryChips.push(`Group By: ${DIMENSION_LABELS[groupBy]}`);
    }
  }

  return (
    <div
      className="bg-card border-border flex items-start gap-2 rounded-xl border p-3 lg:hidden"
      data-slot="usage-analytics-mobile-filter-bar"
    >
      <Button
        variant="outline"
        size="sm"
        className="min-h-11 shrink-0 gap-2"
        onClick={onOpenFilters}
        aria-haspopup="dialog"
      >
        <SlidersHorizontal className="h-4 w-4" />
        Filters
        {showUsageControls && activeFilters.length > 0 && (
          <Badge
            variant="secondary"
            className="pointer-events-none px-1.5 py-0 text-[10px]"
            aria-label={`${activeFilters.length} active dimension filters`}
          >
            {activeFilters.length}
          </Badge>
        )}
      </Button>
      <div
        className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Active usage filters"
      >
        {summaryChips.map(chip => (
          <span
            key={chip}
            data-usage-summary-chip="true"
            className="border-border bg-surface-inset/60 text-muted-foreground inline-flex max-w-full min-w-0 shrink-0 items-center rounded-full border px-2.5 py-1 text-xs"
          >
            <span className="min-w-0 truncate">{chip}</span>
          </span>
        ))}
        {showUsageControls && activeFilters.length > 0 && (
          <>
            <ActiveFilterChips
              activeFilters={activeFilters}
              onRemoveFilter={onRemoveFilter}
              labelForDimensionValue={labelForDimensionValue}
            />
            <Button
              variant="ghost"
              size="sm"
              className="pointer-coarse:min-h-11 shrink-0 px-2 text-xs"
              onClick={onClearAllFilters}
            >
              Clear all
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function ToolbarField({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-[132px] flex-col gap-1">
      <label htmlFor={id} className="text-muted-foreground text-xs font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

function ActiveFilterChips({
  activeFilters,
  onRemoveFilter,
  labelForDimensionValue,
}: {
  activeFilters: ActiveFilter[];
  onRemoveFilter: (filter: ActiveFilter) => void;
  labelForDimensionValue: (dim: Dimension, value: string) => string;
}) {
  return (
    <>
      {activeFilters.map(f => {
        const valueLabel = labelForDimensionValue(f.dimension, f.value);
        const directionLabel = f.direction === 'exclude' ? 'Not ' : '';
        return (
          <span
            key={`${f.dimension}-${f.direction}-${f.value}`}
            data-usage-active-filter="true"
            className="border-border bg-surface-overlay/70 text-foreground inline-flex max-w-full min-w-0 shrink-0 items-center gap-1 rounded-full border py-1 pr-1 pl-2.5 text-xs"
          >
            <span className="text-muted-foreground shrink-0 text-[10px] font-semibold tracking-wide uppercase">
              {directionLabel}
              {DIMENSION_LABELS[f.dimension]}
            </span>
            <span className="max-w-[140px] min-w-0 truncate">{valueLabel}</span>
            <Button
              variant="ghost"
              size="sm"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 h-5 w-5 shrink-0 p-0"
              onClick={() => onRemoveFilter(f)}
              aria-label={`Remove ${f.direction === 'exclude' ? 'excluded ' : ''}${DIMENSION_LABELS[f.dimension]} filter ${valueLabel}`}
            >
              <X className="h-3 w-3" />
            </Button>
          </span>
        );
      })}
    </>
  );
}
