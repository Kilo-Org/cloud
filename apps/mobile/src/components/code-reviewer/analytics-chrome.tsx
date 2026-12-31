import { type ReactNode } from 'react';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { type LucideIcon } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  CODE_REVIEW_ANALYTICS_PERIOD_DAYS,
  CODE_REVIEW_ANALYTICS_PLATFORMS,
  type CodeReviewAnalyticsPeriodDays,
} from '@kilocode/app-shared/code-review';
import { PLATFORM_CAPABILITIES } from '@/lib/code-reviewer-config';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

/**
 * The day window the dashboard covers. The label is the day count and its unit
 * in one existing catalog string — the same three the usage screen paints for
 * the same windows — so a segment reads "30 days" instead of a bare number the
 * reader cannot attribute to days.
 */
const PERIOD_LABEL_KEYS = {
  7: 'spendAlerts.window7d',
  30: 'spendAlerts.window30d',
  90: 'usage.range90d',
} as const satisfies Record<CodeReviewAnalyticsPeriodDays, string>;

export const PERIOD_OPTIONS = CODE_REVIEW_ANALYTICS_PERIOD_DAYS.map(days => ({
  value: String(days),
  labelKey: PERIOD_LABEL_KEYS[days],
}));

export const PLATFORM_OPTIONS = CODE_REVIEW_ANALYTICS_PLATFORMS.map(platform => ({
  value: platform,
  label: PLATFORM_CAPABILITIES[platform].label,
}));

/** One figure of the dashboard's two-by-two summary. */
export function MetricCard({
  icon: Icon,
  label,
  value,
}: Readonly<{ icon: LucideIcon; label: string; value: string }>) {
  const colors = useThemeColors();
  return (
    <Card className="min-w-0 flex-1 justify-between gap-1">
      <View className="flex-row items-center gap-2">
        <Icon size={14} color={colors.mutedForeground} />
        <Text variant="muted" className="min-w-0 flex-1 text-xs" numberOfLines={2}>
          {label}
        </Text>
      </View>
      <Text variant="figure">{value}</Text>
    </Card>
  );
}

function BreakdownCardSkeleton({ rows }: Readonly<{ rows: number }>) {
  return (
    <Card>
      <Skeleton className="h-4 w-28 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
      {Array.from({ length: rows }, (_, index) => (
        <View key={index} className="gap-1.5">
          <View className="flex-row items-center justify-between gap-3">
            <Skeleton className="h-3 w-24 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
            <Skeleton className="h-3 w-8 rounded bg-muted-soft dark:bg-muted-foreground" />
          </View>
          <Skeleton className="h-2 w-full rounded-full bg-muted-soft dark:bg-muted-foreground" />
        </View>
      ))}
    </Card>
  );
}

function SeverityLegendSkeleton() {
  return (
    <View className="flex-row flex-wrap items-center gap-3">
      <View className="flex-row items-center gap-1.5">
        <Skeleton className="h-2 w-2 rounded-full bg-muted-soft dark:bg-muted-foreground" />
        <Skeleton className="h-4 w-12 rounded bg-muted-soft dark:bg-muted-foreground" />
      </View>
      <View className="flex-row items-center gap-1.5">
        <Skeleton className="h-2 w-2 rounded-full bg-muted-soft dark:bg-muted-foreground" />
        <Skeleton className="h-4 w-16 rounded bg-muted-soft dark:bg-muted-foreground" />
      </View>
      <View className="flex-row items-center gap-1.5">
        <Skeleton className="h-2 w-2 rounded-full bg-muted-soft dark:bg-muted-foreground" />
        <Skeleton className="h-4 w-20 rounded bg-muted-soft dark:bg-muted-foreground" />
      </View>
    </View>
  );
}

/** Space matching the change-profile, reviewer-model, and finding cards. */
export function AnalyticsBreakdownsSkeleton(): ReactNode {
  return (
    <View className="gap-6">
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <Skeleton className="h-4 w-full rounded bg-muted-soft dark:bg-muted-foreground" />
        <BreakdownCardSkeleton rows={4} />
        <BreakdownCardSkeleton rows={3} />
        <BreakdownCardSkeleton rows={4} />
      </View>
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <Skeleton className="h-4 w-full rounded bg-muted-soft dark:bg-muted-foreground" />
        <SeverityLegendSkeleton />
        <BreakdownCardSkeleton rows={2} />
      </View>
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <Skeleton className="h-4 w-full rounded bg-muted-soft dark:bg-muted-foreground" />
        <SeverityLegendSkeleton />
        <BreakdownCardSkeleton rows={2} />
        <BreakdownCardSkeleton rows={2} />
      </View>
    </View>
  );
}

/**
 * The dashboard's first paint: the segment row, four figure cards, breakdown
 * cards and two rows.
 */
export function AnalyticsSkeleton(): ReactNode {
  return (
    <View className="gap-6">
      <Skeleton className="h-10 w-full rounded-md bg-muted-soft dark:bg-muted-foreground" />
      <View className="gap-3">
        <View className="flex-row gap-3">
          <Card className="flex-1">
            <Skeleton className="h-3 w-20 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
            <Skeleton className="h-7 w-16 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
          </Card>
          <Card className="flex-1">
            <Skeleton className="h-3 w-20 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
            <Skeleton className="h-7 w-16 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
          </Card>
        </View>
        <View className="flex-row gap-3">
          <Card className="flex-1">
            <Skeleton className="h-3 w-20 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
            <Skeleton className="h-7 w-16 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
          </Card>
          <Card className="flex-1">
            <Skeleton className="h-3 w-20 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
            <Skeleton className="h-7 w-16 max-w-full rounded bg-muted-soft dark:bg-muted-foreground" />
          </Card>
        </View>
      </View>
      <AnalyticsBreakdownsSkeleton />
      <RowGroup leadingTile>
        {Array.from({ length: 2 }, (_, index) => (
          <RowSkeleton key={index} tile subtitle />
        ))}
      </RowGroup>
    </View>
  );
}
