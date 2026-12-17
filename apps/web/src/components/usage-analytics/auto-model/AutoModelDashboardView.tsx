'use client';

import { useMemo, useState } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { Info } from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { ClassifierSubtaskType, ClassifierTaskType } from '@kilocode/auto-routing-contracts';
import {
  AUTO_MODEL_PERIOD_LABELS,
  AUTO_MODEL_STRATEGY_LABELS,
  autoModelPeriodDateRange,
  buildComparisonOptions,
  buildCumulativeCostSeries,
  buildSimpleUsageBars,
  buildStackedTaskUsage,
  buildTaskModelRows,
  computeBenchmarkQualitySummary,
  filterAutoModelRequests,
  strategyFilterModels,
  type AutoModelCrossFilter,
  type AutoModelPeriod,
  type AutoModelStrategy,
  type AutoUsageGroup,
} from './auto-model-dashboard-data';
import { AutoModelKpiStrip } from './AutoModelKpiStrip';
import { CumulativeCostChartCard } from './CumulativeCostChartCard';
import { TaskModelBreakdownCard } from './TaskModelBreakdownCard';
import { AutoUsageBreakdownCard } from './AutoUsageBreakdownCard';
import { AutoModelRequestsCard } from './AutoModelRequestsCard';

const STALE_TIME_MS = 5 * 60 * 1000;
const MICRODOLLARS_PER_USD = 1_000_000;

function formatUtcDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}

export function AutoModelDashboardView({
  organizationId,
  organizationIds,
  organizationName,
  isOrgWideView,
  canReadOrgRequestLogs,
}: {
  /** Selected concrete org id, or null in personal / all-orgs aggregate mode. */
  readonly organizationId: string | null;
  /** Non-null only in the "All Organizations" aggregate view. */
  readonly organizationIds: readonly string[] | null;
  readonly organizationName?: string;
  readonly isOrgWideView: boolean;
  /** True for personal context (user's own logs) or org Owner/Admin/Billing Manager. */
  readonly canReadOrgRequestLogs: boolean;
}) {
  const trpc = useTRPC();
  const [period, setPeriod] = useState<AutoModelPeriod>('30d');
  const [strategy, setStrategy] = useState<AutoModelStrategy>('all');
  const [comparisonId, setComparisonId] = useState<string>('benchmark');
  const [usageGroup, setUsageGroup] = useState<AutoUsageGroup>('agents');
  const [activeFilter, setActiveFilter] = useState<AutoModelCrossFilter | null>(null);

  const dateRange = useMemo(() => autoModelPeriodDateRange(period), [period]);
  const strategyModels = useMemo(() => strategyFilterModels(strategy), [strategy]);

  const baseScope = useMemo(() => {
    const scopeInput: {
      organizationId?: string;
      organizationIds?: string[];
      viewAs?: 'self' | 'org-wide';
    } = {};
    if (organizationIds && organizationIds.length > 0) {
      scopeInput.organizationIds = [...organizationIds];
      scopeInput.viewAs = 'org-wide';
    } else if (organizationId) {
      scopeInput.organizationId = organizationId;
      scopeInput.viewAs = isOrgWideView ? 'org-wide' : 'self';
    }
    return scopeInput;
  }, [organizationId, organizationIds, isOrgWideView]);

  const commonFilters = useMemo(
    () => ({
      ...baseScope,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      granularity: 'day' as const,
      costSource: 'cost' as const,
    }),
    [baseScope, dateRange]
  );

  // 1. Overall summary (Auto vs manual vs unknown vs classifier + distinctUsers)
  const summaryQuery = useQuery({
    ...trpc.autoRoutingAnalytics.getSummary.queryOptions(commonFilters),
    staleTime: STALE_TIME_MS,
  });

  // 2. Daily savings vs published benchmark baseline (per UTC day, subtask, router)
  const dailySavingsQuery = useQuery({
    ...trpc.autoRoutingAnalytics.getDailySavings.queryOptions({
      ...baseScope,
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
    }),
    staleTime: STALE_TIME_MS,
  });

  // 3. Task x Subtask x Model table filtered to the active Auto strategy
  const taskModelTableQuery = useQuery({
    ...trpc.autoRoutingAnalytics.getTable.queryOptions({
      ...commonFilters,
      autoModels: strategyModels,
      groupBy: ['taskType', 'subtaskType', 'model'],
      limit: 5000,
    }),
    staleTime: STALE_TIME_MS,
  });

  // 4. Breakdown by agent/mode (Auto strategy requests)
  const agentsBreakdownQuery = useQuery({
    ...trpc.autoRoutingAnalytics.getBreakdown.queryOptions({
      ...commonFilters,
      autoModels: strategyModels,
      dimension: 'mode',
      metric: 'requests',
      limit: 25,
    }),
    staleTime: STALE_TIME_MS,
  });

  // 5. Breakdown by served model (Auto strategy requests)
  const modelsBreakdownQuery = useQuery({
    ...trpc.autoRoutingAnalytics.getBreakdown.queryOptions({
      ...commonFilters,
      autoModels: strategyModels,
      dimension: 'model',
      metric: 'requests',
      limit: 25,
    }),
    staleTime: STALE_TIME_MS,
  });

  // 6. Top non-Auto models (for comparison dropdown: Cost vs <manual model>)
  const manualModelsTableQuery = useQuery({
    ...trpc.autoRoutingAnalytics.getTable.queryOptions({
      ...commonFilters,
      excludedAutoModels: ['kilo-auto/efficient', 'kilo-auto/frontier', 'kilo-auto/balanced'],
      groupBy: ['model'],
      limit: 200,
    }),
    staleTime: STALE_TIME_MS,
  });

  // 7. Live recent Auto Model requests (org or personal)
  const requestLogAutoFilter =
    strategy === 'efficient'
      ? { autoModel: 'kilo-auto/efficient' as const }
      : strategy === 'frontier'
        ? { autoModel: 'kilo-auto/frontier' as const }
        : { autoOnly: true };

  const requestLogTaskFilter =
    activeFilter?.type === 'task' && activeFilter.value !== 'unknown'
      ? { taskType: activeFilter.value as ClassifierTaskType }
      : activeFilter?.type === 'subtask'
        ? { subtask: activeFilter.value as ClassifierSubtaskType }
        : activeFilter?.type === 'model'
          ? { modelPrefix: activeFilter.value }
          : {};

  const canQueryOrgLogs = Boolean(organizationId && canReadOrgRequestLogs && !organizationIds);
  const canQueryPersonalLogs = !organizationId && !organizationIds;

  const orgRequestsQuery = useQuery({
    ...trpc.organizations.requestLogs.list.queryOptions(
      canQueryOrgLogs && organizationId
        ? {
            organizationId,
            ...requestLogAutoFilter,
            ...requestLogTaskFilter,
          }
        : skipToken
    ),
    staleTime: 60_000,
  });

  const personalRequestsQuery = useQuery({
    ...trpc.requestLogs.list.queryOptions(
      canQueryPersonalLogs
        ? {
            ...requestLogAutoFilter,
            ...requestLogTaskFilter,
          }
        : skipToken
    ),
    staleTime: 60_000,
  });

  const rawRequestRows = canQueryOrgLogs
    ? (orgRequestsQuery.data ?? [])
    : canQueryPersonalLogs
      ? (personalRequestsQuery.data ?? [])
      : [];
  const requestsLoading = canQueryOrgLogs
    ? orgRequestsQuery.isPending
    : canQueryPersonalLogs
      ? personalRequestsQuery.isPending
      : false;

  const manualModels = useMemo(() => {
    const byModel = new Map<string, { requestCount: number; costMicrodollars: number }>();
    for (const row of manualModelsTableQuery.data?.rows ?? []) {
      const model = row.dimensions.model;
      if (!model) continue;
      const prev = byModel.get(model) ?? { requestCount: 0, costMicrodollars: 0 };
      prev.requestCount += row.requestCount;
      prev.costMicrodollars += row.costMicrodollars;
      byModel.set(model, prev);
    }
    return [...byModel.entries()].map(([model, agg]) => ({
      model,
      requestCount: agg.requestCount,
      costMicrodollars: agg.costMicrodollars,
    }));
  }, [manualModelsTableQuery.data]);

  const comparisonOptions = useMemo(
    () =>
      buildComparisonOptions({
        summary: summaryQuery.data,
        dailySavings: dailySavingsQuery.data,
        strategy,
        manualModels,
      }),
    [summaryQuery.data, dailySavingsQuery.data, strategy, manualModels]
  );

  const activeComparison =
    comparisonOptions.find(opt => opt.id === comparisonId) ?? comparisonOptions[0];

  const cumulativeSeries = useMemo(
    () =>
      buildCumulativeCostSeries({
        dailySavings: dailySavingsQuery.data,
        strategy,
        comparison: activeComparison,
      }),
    [dailySavingsQuery.data, strategy, activeComparison]
  );

  const qualitySummary = useMemo(
    () =>
      computeBenchmarkQualitySummary({
        dailySavings: dailySavingsQuery.data,
        strategy,
      }),
    [dailySavingsQuery.data, strategy]
  );

  const taskPerformanceRows = useMemo(
    () =>
      buildTaskModelRows({
        table: taskModelTableQuery.data,
        dailySavings: dailySavingsQuery.data,
        strategy,
      }),
    [taskModelTableQuery.data, dailySavingsQuery.data, strategy]
  );

  const agentBars = useMemo(
    () => buildSimpleUsageBars(agentsBreakdownQuery.data, 'agents'),
    [agentsBreakdownQuery.data]
  );
  const taskBars = useMemo(
    () => buildStackedTaskUsage(taskModelTableQuery.data),
    [taskModelTableQuery.data]
  );
  const modelBars = useMemo(
    () => buildSimpleUsageBars(modelsBreakdownQuery.data, 'models'),
    [modelsBreakdownQuery.data]
  );

  // Spend & requests for the selected strategy (summary for 'all', table sum for single strategy)
  const { strategySpendUsd, strategyRequestCount } = useMemo(() => {
    if (strategy === 'all' && summaryQuery.data) {
      return {
        strategySpendUsd:
          summaryQuery.data.usageSelection.auto.costMicrodollars / MICRODOLLARS_PER_USD,
        strategyRequestCount: summaryQuery.data.usageSelection.auto.requestCount,
      };
    }
    let costMicrodollars = 0;
    let requestCount = 0;
    for (const row of taskModelTableQuery.data?.rows ?? []) {
      costMicrodollars += row.costMicrodollars;
      requestCount += row.requestCount;
    }
    return {
      strategySpendUsd: costMicrodollars / MICRODOLLARS_PER_USD,
      strategyRequestCount: requestCount,
    };
  }, [strategy, summaryQuery.data, taskModelTableQuery.data]);

  const filteredRequests = useMemo(
    () => filterAutoModelRequests(rawRequestRows, activeFilter),
    [rawRequestRows, activeFilter]
  );

  const notEstimatedCostUsd =
    (dailySavingsQuery.data?.notEstimatedCostMicrodollars ?? 0) / MICRODOLLARS_PER_USD;
  const taskLabelsSince = taskModelTableQuery.data?.taskLabelsAvailableSince;
  const showCoverageNotice =
    Boolean(taskLabelsSince && Date.parse(taskLabelsSince) > Date.parse(dateRange.startDate)) ||
    Boolean(
      dailySavingsQuery.data?.dataAvailableSince &&
      Date.parse(dailySavingsQuery.data.dataAvailableSince) > Date.parse(dateRange.startDate)
    );

  const scopeLabel = organizationIds
    ? 'your organizations'
    : organizationName
      ? organizationName
      : 'your account';

  return (
    <div className="flex flex-col gap-5" data-testid="auto-model-dashboard">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-foreground text-base font-semibold">Auto Model</h2>
          <p className="text-muted-foreground text-xs">
            How automatic routing performs across {scopeLabel}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={period} onValueChange={v => setPeriod(v as AutoModelPeriod)}>
            <SelectTrigger size="sm" aria-label="Period" className="h-8 w-36 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(['7d', '30d', '90d'] as const).map(option => (
                <SelectItem key={option} value={option}>
                  {AUTO_MODEL_PERIOD_LABELS[option]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select value={strategy} onValueChange={v => setStrategy(v as AutoModelStrategy)}>
            <SelectTrigger size="sm" aria-label="Strategy" className="h-8 w-36 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(['all', 'efficient', 'frontier'] as const).map(option => (
                <SelectItem key={option} value={option}>
                  {AUTO_MODEL_STRATEGY_LABELS[option]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {showCoverageNotice && (
        <Alert className="py-2.5 text-xs">
          <Info className="size-4" />
          <AlertDescription className="text-xs">
            {taskLabelsSince && (
              <>
                Task labels are verified from {formatUtcDate(taskLabelsSince)} (earlier or live
                hours appear under Unclassified).{' '}
              </>
            )}
            {dailySavingsQuery.data?.dataAvailableSince && (
              <>
                Savings estimates cover settled hours from{' '}
                {formatUtcDate(dailySavingsQuery.data.dataAvailableSince)}.
              </>
            )}
          </AlertDescription>
        </Alert>
      )}

      <AutoModelKpiStrip
        loading={summaryQuery.isPending || dailySavingsQuery.isPending}
        isOrgWideView={isOrgWideView}
        summary={summaryQuery.data}
        series={cumulativeSeries}
        comparison={activeComparison}
        quality={qualitySummary}
        strategySpendUsd={strategySpendUsd}
        strategyRequestCount={strategyRequestCount}
        notEstimatedCostUsd={notEstimatedCostUsd}
        baselineUnavailableReason={dailySavingsQuery.data?.baselineUnavailableReason ?? null}
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <CumulativeCostChartCard
          loading={dailySavingsQuery.isPending}
          series={cumulativeSeries}
          comparison={activeComparison}
          comparisonOptions={comparisonOptions}
          onComparisonChange={setComparisonId}
          baselineUnavailableReason={dailySavingsQuery.data?.baselineUnavailableReason ?? null}
        />

        <TaskModelBreakdownCard
          loading={taskModelTableQuery.isPending || dailySavingsQuery.isPending}
          rows={taskPerformanceRows}
          activeFilter={activeFilter}
          onSelectFilter={setActiveFilter}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(320px,1fr)_2fr]">
        <AutoUsageBreakdownCard
          loading={
            usageGroup === 'agents'
              ? agentsBreakdownQuery.isPending
              : usageGroup === 'tasks'
                ? taskModelTableQuery.isPending
                : modelsBreakdownQuery.isPending
          }
          group={usageGroup}
          onGroupChange={setUsageGroup}
          agents={agentBars}
          tasks={taskBars}
          models={modelBars}
          activeFilter={activeFilter}
          onSelectFilter={setActiveFilter}
        />

        <AutoModelRequestsCard
          loading={requestsLoading}
          canReadRequestLogs={canQueryOrgLogs || canQueryPersonalLogs}
          organizationId={organizationId}
          isOrgWideView={isOrgWideView}
          strategy={strategy}
          rows={filteredRequests}
          totalRequestCount={strategyRequestCount}
          activeFilter={activeFilter}
          onClearFilter={() => setActiveFilter(null)}
        />
      </div>
    </div>
  );
}
