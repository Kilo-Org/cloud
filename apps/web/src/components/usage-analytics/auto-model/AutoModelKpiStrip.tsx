'use client';

import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type {
  AutoRoutingSummary,
  BenchmarkQualitySummary,
  ComparisonOption,
  CumulativeCostSeries,
} from './auto-model-dashboard-data';

function formatUsdWholeOrCents(amountUsd: number): string {
  const abs = Math.abs(amountUsd);
  const sign = amountUsd < 0 ? '-' : '';
  if (abs >= 100) {
    return `${sign}$${Math.round(abs).toLocaleString()}`;
  }
  return `${sign}$${abs.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function EstimateBadge() {
  return (
    <Badge
      variant="outline"
      className="text-muted-foreground ml-1.5 h-4 rounded-full px-1.5 py-0 text-[10px] font-normal"
    >
      Estimate
    </Badge>
  );
}

export function AutoModelKpiStrip({
  loading,
  isOrgWideView,
  summary,
  series,
  comparison,
  quality,
  strategySpendUsd,
  strategyRequestCount,
  notEstimatedCostUsd,
  baselineUnavailableReason,
}: {
  readonly loading: boolean;
  readonly isOrgWideView: boolean;
  readonly summary: AutoRoutingSummary | undefined;
  readonly series: CumulativeCostSeries;
  readonly comparison: ComparisonOption;
  readonly quality: BenchmarkQualitySummary;
  readonly strategySpendUsd: number;
  readonly strategyRequestCount: number;
  readonly notEstimatedCostUsd: number;
  readonly baselineUnavailableReason: 'spend' | 'coverage' | 'benchmark' | null;
}) {
  const autoUsers = summary?.usageSelection.auto.distinctUsers ?? 0;
  const totalUsers = summary?.distinctUsers ?? 0;
  const userSharePct = totalUsers > 0 ? Math.round((autoUsers / totalUsers) * 100) : 0;

  const totalRequests = summary?.requestCount ?? 0;
  const autoRequests = summary?.usageSelection.auto.requestCount ?? 0;
  const requestSharePct = totalRequests > 0 ? Math.round((autoRequests / totalRequests) * 100) : 0;

  const savingsDisplay =
    series.hasEstimate && series.totalSavingsUsd !== null
      ? `${series.totalSavingsUsd >= 0 ? '~' : ''}${formatUsdWholeOrCents(series.totalSavingsUsd)}`
      : '—';
  const savingsSubtext = baselineUnavailableReason
    ? 'Baseline temporarily unavailable'
    : !series.hasEstimate || series.savingsPct === null
      ? 'No covered savings data in period'
      : series.savingsPct >= 0
        ? `${series.savingsPct}% less than ${comparison.shortLabel}`
        : `${Math.abs(series.savingsPct)}% more than ${comparison.shortLabel}`;

  const qualityDisplay =
    quality.weightedBaselineAccuracyPct !== null
      ? `${quality.weightedBaselineAccuracyPct}%`
      : quality.minAccuracyPct !== null
        ? `≥${quality.minAccuracyPct}%`
        : '—';
  const qualitySubtext =
    quality.minAccuracyPct !== null && quality.costShareOfBaselinePct !== null
      ? `bar ${quality.minAccuracyPct}%, at ${quality.costShareOfBaselinePct}% of baseline cost`
      : quality.minAccuracyPct !== null
        ? `benchmark quality bar ${quality.minAccuracyPct}%`
        : 'No benchmark coverage in period';

  return (
    <Card className="grid grid-cols-1 overflow-hidden p-0 sm:grid-cols-2 lg:grid-cols-4">
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex flex-col gap-1 px-5 py-4" data-testid="auto-model-kpi-savings">
            <span className="text-muted-foreground inline-flex items-center text-xs">
              Estimated savings
              <EstimateBadge />
            </span>
            {loading ? (
              <Skeleton className="mt-1 h-7 w-24" />
            ) : (
              <span className="text-foreground text-[26px] leading-tight font-semibold tracking-tight tabular-nums">
                {savingsDisplay}
              </span>
            )}
            <span className="text-muted-foreground truncate text-xs">{savingsSubtext}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-72 text-xs">
          Compares billed cost of confirmed Auto Model answers against {comparison.label}. Estimates
          only, not billing; negatives are preserved.
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <div
            className="border-border flex flex-col gap-1 border-t px-5 py-4 sm:border-t-0 sm:border-l"
            data-testid="auto-model-kpi-quality"
          >
            <span className="text-muted-foreground inline-flex items-center text-xs">
              Quality bar kept
              <EstimateBadge />
            </span>
            {loading ? (
              <Skeleton className="mt-1 h-7 w-20" />
            ) : (
              <span className="text-foreground text-[26px] leading-tight font-semibold tracking-tight tabular-nums">
                {qualityDisplay}
              </span>
            )}
            <span className="text-muted-foreground truncate text-xs">{qualitySubtext}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-72 text-xs">
          Published Kilo benchmark accuracy bar weighted across your confirmed Auto Model subtask
          mix, compared with baseline cost.
        </TooltipContent>
      </Tooltip>

      <div
        className="border-border flex flex-col gap-1 border-t px-5 py-4 lg:border-t-0 lg:border-l"
        data-testid="auto-model-kpi-adoption"
      >
        <span className="text-muted-foreground text-xs">
          {isOrgWideView ? 'Developers using Auto' : 'Auto Model adoption'}
        </span>
        {loading ? (
          <Skeleton className="mt-1 h-7 w-24" />
        ) : isOrgWideView ? (
          <span className="text-foreground text-[26px] leading-tight font-semibold tracking-tight tabular-nums">
            {autoUsers.toLocaleString()}{' '}
            <span className="text-muted-foreground text-sm font-normal">
              / {totalUsers.toLocaleString()}
            </span>
          </span>
        ) : (
          <span className="text-foreground text-[26px] leading-tight font-semibold tracking-tight tabular-nums">
            {requestSharePct}%
          </span>
        )}
        <span className="text-muted-foreground truncate text-xs">
          {isOrgWideView
            ? `${userSharePct}% of active developers in period`
            : `${autoRequests.toLocaleString()} of ${totalRequests.toLocaleString()} requests`}
        </span>
      </div>

      <Tooltip>
        <TooltipTrigger asChild>
          <div
            className={cn(
              'border-border flex flex-col gap-1 border-t px-5 py-4 sm:border-l lg:border-t-0'
            )}
            data-testid="auto-model-kpi-spend"
          >
            <span className="text-muted-foreground text-xs">Auto Model spend</span>
            {loading ? (
              <Skeleton className="mt-1 h-7 w-24" />
            ) : (
              <span className="text-foreground text-[26px] leading-tight font-semibold tracking-tight tabular-nums">
                {formatUsdWholeOrCents(strategySpendUsd)}
              </span>
            )}
            <span className="text-muted-foreground truncate text-xs tabular-nums">
              {strategyRequestCount.toLocaleString()} requests
              {notEstimatedCostUsd > 0
                ? ` · ${formatUsdWholeOrCents(notEstimatedCostUsd)} unestimated`
                : ''}
            </span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-72 text-xs">
          Total Auto Model billed spend for the selected strategy and period. Unestimated spend
          includes unclassified, fallback, or uncovered-hour requests excluded from savings.
        </TooltipContent>
      </Tooltip>
    </Card>
  );
}
