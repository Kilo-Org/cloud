'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { formatCodeReviewSeconds } from './code-review-format';

type WaitTimeSummaryData = {
  waitStartedCount: number;
  avgWaitSeconds: number;
  p95WaitSeconds: number;
  p99WaitSeconds: number;
  maxWaitSeconds: number;
  waitWithinFiveMinuteRate: number;
};

export function CodeReviewWaitTimeSummary({ data }: { data: WaitTimeSummaryData }) {
  const hasStartedReviews = data.waitStartedCount > 0;
  const startedReviewText = hasStartedReviews
    ? `${data.waitStartedCount.toLocaleString()} started reviews`
    : 'No started reviews';

  return (
    <div className="grid gap-4 md:grid-cols-3">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Avg Wait</CardTitle>
          <CardDescription>{startedReviewText}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold">
            {hasStartedReviews
              ? formatCodeReviewSeconds(data.avgWaitSeconds, { clampSubSecondToZero: true })
              : '-'}
          </div>
          <p className="text-muted-foreground mt-2 text-xs">Created to started</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">P95 Wait</CardTitle>
          <CardDescription>
            {hasStartedReviews ? 'Started review latency' : 'No started reviews'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold">
            {hasStartedReviews
              ? formatCodeReviewSeconds(data.p95WaitSeconds, { clampSubSecondToZero: true })
              : '-'}
          </div>
          {hasStartedReviews && (
            <div className="text-muted-foreground mt-2 space-y-0.5 text-xs">
              <div>
                P99: {formatCodeReviewSeconds(data.p99WaitSeconds, { clampSubSecondToZero: true })}
              </div>
              <div>
                Max: {formatCodeReviewSeconds(data.maxWaitSeconds, { clampSubSecondToZero: true })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-medium">Wait SLO</CardTitle>
          <CardDescription>Started within 5 minutes</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="text-3xl font-bold text-blue-600">
            {hasStartedReviews ? `${data.waitWithinFiveMinuteRate.toFixed(1)}%` : '-'}
          </div>
          <p className="text-muted-foreground mt-2 text-xs">{startedReviewText}</p>
        </CardContent>
      </Card>
    </div>
  );
}
