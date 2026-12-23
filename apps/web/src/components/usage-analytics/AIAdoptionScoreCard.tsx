'use client';
import type { ReactNode } from 'react';
import { AIAdoptionChart } from './AIAdoptionChart';
import { useOrganizationAIAdoptionTimeseries } from '@/app/api/organizations/hooks';
import type { DateRange } from './hooks';

type AIAdoptionScoreCardProps = {
  organizationId: string;
  dateRange: DateRange;
  /** Period control for a view without the usage toolbar. */
  periodControl?: ReactNode;
};

/**
 * Thin adapter that feeds the new dashboard's date range into the
 * existing `AIAdoptionChart`. Rendered only for organization context.
 */
export function AIAdoptionScoreCard({
  organizationId,
  dateRange,
  periodControl,
}: AIAdoptionScoreCardProps) {
  const adoption = useOrganizationAIAdoptionTimeseries(
    organizationId,
    dateRange.startDate,
    dateRange.endDate
  );
  return (
    <AIAdoptionChart
      adoption={
        adoption.error && !adoption.timeseries ? { ...adoption, unavailable: true } : adoption
      }
      organizationId={organizationId}
      periodControl={periodControl}
    />
  );
}
