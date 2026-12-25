'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  getRetryAccountingModeCopy,
  type CodeReviewOverviewStats,
} from '@/lib/code-reviews/admin-contracts';

type StatsData = Pick<
  CodeReviewOverviewStats,
  | 'totalReviews'
  | 'completedCount'
  | 'failedCount'
  | 'cancelledCount'
  | 'interruptedCount'
  | 'inProgressCount'
  | 'billingErrorCount'
  | 'billingRate'
  | 'successRate'
  | 'failureRate'
  | 'cancelledRate'
  | 'avgDurationSeconds'
> & { retryAccountingMode?: CodeReviewOverviewStats['retryAccountingMode'] };

export function CodeReviewStats({ data }: { data: StatsData }) {
  const formatDuration = (seconds: number) => {
    if (seconds === 0) return '-';
    if (seconds < 60) return `${Math.round(seconds)}s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
    return `${(seconds / 3600).toFixed(1)}h`;
  };

  const copy = getRetryAccountingModeCopy(data.retryAccountingMode);
  const unitLabel = copy.unitLabel;
  const completedDescription = `${data.completedCount.toLocaleString()} completed ${unitLabel}`;

  return (
    <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-7">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">{copy.totalTitle}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold">{data.totalReviews.toLocaleString()}</div>
          <div className="text-muted-foreground mt-2 text-xs">{unitLabel}</div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Success Rate</CardTitle>
          <CardDescription>{completedDescription}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold text-green-600">{data.successRate.toFixed(1)}%</div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Failure Rate</CardTitle>
          <CardDescription>
            {data.failedCount.toLocaleString()} failed, {data.interruptedCount.toLocaleString()}{' '}
            interrupted
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold text-red-600">{data.failureRate.toFixed(1)}%</div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Cancelled Rate</CardTitle>
          <CardDescription>{data.cancelledCount.toLocaleString()} cancelled</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold text-yellow-500">{data.cancelledRate.toFixed(1)}%</div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Billing Errors</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold tabular-nums text-orange-500">
            {data.billingRate.toFixed(1)}%
          </div>
          <div className="text-muted-foreground mt-1 text-xs tabular-nums">
            {data.billingErrorCount.toLocaleString()} billing errors
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Avg Run Time</CardTitle>
          <CardDescription>Completed {unitLabel}, excludes queue wait</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold">{formatDuration(data.avgDurationSeconds)}</div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">In Progress</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold tabular-nums text-blue-600">
            {data.inProgressCount.toLocaleString()}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
