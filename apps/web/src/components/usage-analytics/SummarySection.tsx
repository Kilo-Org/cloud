'use client';
import { Activity, Calculator, DollarSign, Hash, Users } from 'lucide-react';
import { MetricCard } from './MetricCard';
import { formatMetric } from './format';
import { formatLargeNumber } from '@/lib/utils';
import type { CostSource, MetricKey, UsageSummary } from './types';
import { UsagePanelError } from './UsagePanelError';
import { Card, CardContent } from '@/components/ui/card';

type SummarySectionProps = {
  summary: UsageSummary | undefined;
  loading: boolean;
  costSource: CostSource;
  /** Show the Active Users card (organization context only). */
  showActiveUsers?: boolean;
  /** The metric Trends shows; its card is highlighted. */
  selectedMetric?: MetricKey;
  /** Makes the cards choose the metric Trends shows. */
  onSelectMetric?: (metric: MetricKey) => void;
  isError?: boolean;
  onRetry?: () => void;
};

/**
 * Compact single-row of primary cost/usage metrics.
 *
 * Renders 4 cards for personal context, 5 cards for organization context
 * (with Active Users). The tokens card shows total tokens with an
 * "{input} in / {output} out" subtext.
 */
export function SummarySection({
  summary,
  loading,
  costSource,
  showActiveUsers,
  selectedMetric,
  onSelectMetric,
  isError = false,
  onRetry,
}: SummarySectionProps) {
  if (isError && summary === undefined) {
    return (
      <Card>
        <CardContent className="p-4">
          <UsagePanelError message="Usage totals could not be loaded." onRetry={onRetry} />
        </CardContent>
      </Card>
    );
  }
  const bots = summary?.distinctBots ?? 0;
  const onlyBots = bots > 0 && bots === summary?.distinctUsers;
  const metricProps = (metric: MetricKey) =>
    onSelectMetric && {
      selected: selectedMetric === metric,
      onClick: () => onSelectMetric(metric),
    };
  const costTitle = costSource === 'market' ? 'Est. Market Cost' : 'Cost';
  const averageCostTitle = costSource === 'market' ? 'Avg Market / Req' : 'Avg Cost / Req';
  const tokensSubtext = summary
    ? `${formatLargeNumber(summary.inputTokens, true)} in / ${formatLargeNumber(summary.outputTokens, true)} out`
    : undefined;

  const gridColsClass = showActiveUsers
    ? 'grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 [&>*:last-child]:col-span-2 sm:[&>*:last-child]:col-span-1'
    : 'grid grid-cols-2 gap-3 sm:grid-cols-4';

  return (
    <div className={gridColsClass}>
      <MetricCard
        title={costTitle}
        value={summary ? formatMetric('cost', summary.costMicrodollars) : '—'}
        icon={DollarSign}
        loading={loading}
        {...metricProps('cost')}
      />
      <MetricCard
        title="Requests"
        value={summary ? formatMetric('requests', summary.requestCount) : '—'}
        icon={Activity}
        loading={loading}
        {...metricProps('requests')}
      />
      <MetricCard
        title={averageCostTitle}
        value={summary ? formatMetric('costPerRequest', summary.costPerRequest) : '—'}
        icon={Calculator}
        loading={loading}
        {...metricProps('costPerRequest')}
      />
      <MetricCard
        title="Tokens"
        value={summary ? formatMetric('tokens', summary.totalTokens) : '—'}
        icon={Hash}
        loading={loading}
        {...metricProps('tokens')}
        subtext={tokensSubtext}
      />
      {showActiveUsers && (
        <MetricCard
          title={onlyBots ? 'Active Bots' : 'Active Users'}
          value={summary ? formatLargeNumber(onlyBots ? bots : summary.distinctUsers - bots) : '—'}
          subtext={!onlyBots && bots > 0 ? `+ ${bots} ${bots === 1 ? 'bot' : 'bots'}` : undefined}
          icon={Users}
          loading={loading}
        />
      )}
    </div>
  );
}
