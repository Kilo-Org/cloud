/* eslint-disable max-lines -- the adoption report owns its score, charts, trends and detail sheet */
import { type ReactNode, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { SEGMENTED_FRAME_HEIGHT_CLASS, SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  AlertTriangle,
  Layers,
  LineChart,
  type LucideIcon,
  Minus,
  RotateCcw,
  Target,
  TrendingDown,
  TrendingUp,
  Users,
  Zap,
} from '@/components/ui/icons';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { UNMEASURED_VALUE } from '@/lib/format';
import { useAIAdoption } from '@/lib/hooks/use-ai-adoption';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type UsageRange } from '@/lib/hooks/usage-window';
import { cn } from '@/lib/utils';

import {
  AIAdoptionDistributionChart,
  AIAdoptionScoreProgress,
  AIAdoptionTimelineChart,
} from './ai-adoption-charts';
import {
  type AIAdoptionMetric,
  type AIAdoptionTimeseries,
  type AIAdoptionTrend,
  buildAIAdoptionChartData,
  buildAIAdoptionHistogram,
  latestAIAdoptionScore,
  sortAIAdoptionUserScores,
} from './ai-adoption-data';
import { AIAdoptionMetricSheet } from './ai-adoption-metric-sheet';
import { selectUsageErrorView } from './usage-error-view';

const EMPTY_TIMESERIES: AIAdoptionTimeseries['timeseries'] = [];
const EMPTY_USER_SCORES: AIAdoptionTimeseries['userScores'] = [];
// The default skeleton fill matches the Card surface in light mode; the muted
// soft token stays visible against both the page and a Card in either theme.
const SKELETON_TONE_CLASS = 'bg-muted-soft';

const TAB_OPTIONS = [
  { value: 'timeline', labelKey: 'usage.aiAdoption.timeline' },
  { value: 'distribution', labelKey: 'usage.aiAdoption.distribution' },
] as const;

type AIAdoptionTab = (typeof TAB_OPTIONS)[number]['value'];

type AIAdoptionViewProps = Readonly<{
  data: AIAdoptionTimeseries | undefined;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  initialTab?: AIAdoptionTab;
}>;

type TrendTileProps = Readonly<{
  icon: LucideIcon;
  label: string;
  description: string;
  trend: AIAdoptionTrend;
  onPress?: () => void;
  openLabel?: string;
}>;

function formatTrendChange(change: number): string {
  return `${change >= 0 ? '+' : ''}${change.toFixed(1)}%`;
}

function TrendTile({ icon: Icon, label, description, trend, onPress, openLabel }: TrendTileProps) {
  const colors = useThemeColors();
  const trendSummary = formatTrendChange(trend.change);
  let TrendIcon: LucideIcon = Minus;
  let trendColor = colors.mutedForeground;
  let trendClass = 'text-muted-foreground';
  if (trend.trend === 'up') {
    TrendIcon = TrendingUp;
    trendColor = colors.good;
    trendClass = 'text-good';
  } else if (trend.trend === 'down') {
    TrendIcon = TrendingDown;
    trendColor = colors.destructive;
    trendClass = 'text-destructive';
  }
  const card = (
    <Card className="flex-1">
      <View className="flex-row items-center gap-2">
        <Icon size={16} color={colors.mutedForeground} />
        <Text variant="caption" className="min-w-0 shrink">
          {label}
        </Text>
      </View>
      <View className="flex-row items-center gap-2">
        <TrendIcon size={16} color={trendColor} />
        <Text variant="stat" className={trendClass}>
          {formatTrendChange(trend.change)}
        </Text>
      </View>
    </Card>
  );
  if (onPress === undefined) {
    return (
      <View
        className="flex-1"
        accessible
        accessibilityLabel={joinAccessibleName([label, trendSummary])}
        accessibilityHint={description}
      >
        {card}
      </View>
    );
  }
  return (
    <Pressable
      className="flex-1 active:opacity-70"
      accessibilityRole="button"
      accessibilityLabel={joinAccessibleName([openLabel ?? label, trendSummary])}
      accessibilityHint={description}
      onPress={onPress}
    >
      {card}
    </Pressable>
  );
}

function LoadingSkeleton() {
  const skel = (className: string) => <Skeleton className={cn(className, SKELETON_TONE_CLASS)} />;
  return (
    <View className="gap-6">
      <Card>
        <View className="flex-row items-center gap-3">
          {skel('h-10 w-10 rounded-lg')}
          <View className="flex-1 gap-2">
            {skel('h-5 w-40')}
            {skel('h-3 w-52')}
          </View>
          <View className="items-end gap-2">
            {skel('h-3 w-16')}
            {skel('h-6 w-12')}
          </View>
        </View>
        {skel('h-2.5 w-full rounded-full')}
      </Card>
      <Skeleton
        className={cn(SEGMENTED_FRAME_HEIGHT_CLASS, 'w-full rounded-lg', SKELETON_TONE_CLASS)}
      />
      <View className="gap-2">
        <Card>{skel('h-48 w-full rounded-lg')}</Card>
        <View className="flex-row justify-between">
          {skel('h-3 w-16')}
          {skel('h-3 w-16')}
        </View>
      </View>
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <View className="gap-3">
          <View className="flex-row gap-3">
            <Card className="flex-1">{skel('h-14 w-full')}</Card>
            <Card className="flex-1">{skel('h-14 w-full')}</Card>
          </View>
          <View className="flex-row gap-3">
            <Card className="flex-1">{skel('h-14 w-full')}</Card>
            <Card className="flex-1">{skel('h-14 w-full')}</Card>
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * The AI adoption report's visual surface. `AIAdoptionView` renders every state
 * against explicit props so the fixture can pin each one without a backend.
 */
export function AIAdoptionView({
  data,
  error,
  isFetching,
  onRetry,
  initialTab = 'timeline',
}: AIAdoptionViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const [activeTab, setActiveTab] = useState<AIAdoptionTab>(initialTab);
  const [openMetric, setOpenMetric] = useState<AIAdoptionMetric | null>(null);
  const timeseries = data?.timeseries ?? EMPTY_TIMESERIES;
  const userScoreData = data?.userScores ?? EMPTY_USER_SCORES;
  const days = useMemo(() => buildAIAdoptionChartData(timeseries), [timeseries]);
  const score = useMemo(() => latestAIAdoptionScore(days), [days]);
  const hasActivity = score !== null;
  const userScores = useMemo(() => sortAIAdoptionUserScores(userScoreData), [userScoreData]);
  const buckets = useMemo(() => buildAIAdoptionHistogram(userScores), [userScores]);
  const tabOptions = TAB_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));

  if (data === undefined) {
    if (error == null) {
      return <LoadingSkeleton />;
    }
    const errorView = selectUsageErrorView(error);
    return (
      <QueryError
        variant={errorView.variant}
        title={errorView.variant === 'server' ? t('usage.aiAdoption.loadErrorTitle') : undefined}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isFetching}
        placement="top"
      />
    );
  }

  const staleErrorView = error == null ? null : selectUsageErrorView(error);

  if (data.unavailable) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title={t('usage.aiAdoption.unavailableTitle')}
        description={t('usage.aiAdoption.unavailableDescription')}
        placement="top"
        action={
          <StateAction
            label={t('common.retry')}
            icon={RotateCcw}
            onPress={onRetry}
            loading={isFetching}
          />
        }
      />
    );
  }

  if (data.isNewOrganization) {
    return (
      <EmptyState
        icon={TrendingUp}
        title={t('usage.aiAdoption.newOrgTitle')}
        description={t('usage.aiAdoption.newOrgDescription')}
        placement="top"
      />
    );
  }

  const trends = data.weeklyTrends;

  let reportBody: ReactNode = null;
  if (activeTab === 'timeline') {
    if (days.length === 0) {
      reportBody = (
        <EmptyState
          icon={LineChart}
          title={t('usage.aiAdoption.noDataTitle')}
          placement="top"
          compact
        />
      );
    } else if (!hasActivity) {
      reportBody = (
        <EmptyState
          icon={LineChart}
          title={t('usage.aiAdoption.noActivityTitle')}
          description={t('usage.aiAdoption.noActivityDescription')}
          placement="top"
          compact
        />
      );
    } else {
      reportBody = (
        <>
          <AIAdoptionTimelineChart
            days={days}
            accessibilityLabel={t('usage.aiAdoption.timelineA11y')}
          />
          {trends !== null && days.length >= 7 && (
            <Section label={t('usage.aiAdoption.weeklyTrends')}>
              <View className="gap-3">
                <View className="flex-row gap-3">
                  <TrendTile
                    icon={Target}
                    label={t('usage.aiAdoption.total')}
                    description={t('usage.aiAdoption.totalDescription')}
                    trend={trends.total}
                  />
                  <TrendTile
                    icon={Zap}
                    label={t('usage.aiAdoption.frequency')}
                    description={t('usage.aiAdoption.frequencyDescription')}
                    trend={trends.frequency}
                    openLabel={t('usage.aiAdoption.openMetric', {
                      metric: t('usage.aiAdoption.frequency'),
                    })}
                    onPress={() => {
                      setOpenMetric('frequency');
                    }}
                  />
                </View>
                <View className="flex-row gap-3">
                  <TrendTile
                    icon={Layers}
                    label={t('usage.aiAdoption.depth')}
                    description={t('usage.aiAdoption.depthDescription')}
                    trend={trends.depth}
                    openLabel={t('usage.aiAdoption.openMetric', {
                      metric: t('usage.aiAdoption.depth'),
                    })}
                    onPress={() => {
                      setOpenMetric('depth');
                    }}
                  />
                  <TrendTile
                    icon={Users}
                    label={t('usage.aiAdoption.coverage')}
                    description={t('usage.aiAdoption.coverageDescription')}
                    trend={trends.coverage}
                    openLabel={t('usage.aiAdoption.openMetric', {
                      metric: t('usage.aiAdoption.coverage'),
                    })}
                    onPress={() => {
                      setOpenMetric('coverage');
                    }}
                  />
                </View>
              </View>
            </Section>
          )}
        </>
      );
    }
  } else if (userScores.length === 0) {
    reportBody = (
      <EmptyState
        icon={Users}
        title={t('usage.aiAdoption.noUserDataTitle')}
        description={t('usage.aiAdoption.noUserDataDescription')}
        placement="top"
        compact
      />
    );
  } else {
    reportBody = (
      <>
        <AIAdoptionDistributionChart
          buckets={buckets}
          accessibilityLabel={t('usage.aiAdoption.distributionA11y')}
        />
        <Section label={t('usage.aiAdoption.individualUsers')}>
          <RowGroup>
            {userScores.map((user, index) => (
              <RowFrame
                key={`${index}-${user.total}`}
                title={t('usage.aiAdoption.userLabel', { index: index + 1 })}
                subtitle={{
                  text: t('usage.aiAdoption.userDetail', {
                    frequency: user.frequency,
                    depth: user.depth,
                    coverage: user.coverage,
                  }),
                  numberOfLines: 2,
                }}
                trailing={{ kind: 'value', text: `${user.total}%`, face: 'numeric' }}
                accessibilityLabel={joinAccessibleName([
                  t('usage.aiAdoption.userScoreA11y', {
                    index: index + 1,
                    total: user.total,
                  }),
                  t('usage.aiAdoption.userDetail', {
                    frequency: user.frequency,
                    depth: user.depth,
                    coverage: user.coverage,
                  }),
                ])}
              />
            ))}
          </RowGroup>
        </Section>
      </>
    );
  }

  return (
    <View className="gap-6">
      {staleErrorView !== null && (
        <QueryError
          variant={staleErrorView.variant}
          onRetry={staleErrorView.showRetry ? onRetry : undefined}
          isRetrying={isFetching}
          placement="top"
          compact
        />
      )}
      <Card>
        <View className="flex-row items-center gap-3">
          <View className="h-10 w-10 items-center justify-center rounded-lg bg-info-tile-bg">
            <TrendingUp size={20} color={colors.info} />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text variant="heading">{t('usage.aiAdoption.title')}</Text>
            <Text variant="muted">{t('usage.aiAdoption.subtitle')}</Text>
          </View>
          <View className="shrink-0 items-end gap-1">
            <Text variant="caption">{t('usage.aiAdoption.current')}</Text>
            <Text variant="stat">{score === null ? UNMEASURED_VALUE : `${score}%`}</Text>
          </View>
        </View>
        <AIAdoptionScoreProgress score={score} />
      </Card>
      <SegmentedControl
        options={tabOptions}
        value={activeTab}
        onChange={setActiveTab}
        accessibilityLabel={t('usage.aiAdoption.viewPicker')}
        semantics="tabs"
      />
      {reportBody}
      <AIAdoptionMetricSheet
        metric={openMetric}
        days={days}
        onClose={() => {
          setOpenMetric(null);
        }}
      />
    </View>
  );
}

type AIAdoptionSectionProps = Readonly<{
  organizationId: string;
  range: UsageRange;
}>;

/** The connected AI adoption section for one organization and usage range. */
export function AIAdoptionSection({ organizationId, range }: AIAdoptionSectionProps) {
  const adoption = useAIAdoption(organizationId, range);
  const handleRetry = adoption.refetch;
  return (
    <AIAdoptionView
      data={adoption.data}
      error={adoption.error}
      isFetching={adoption.isFetching}
      onRetry={handleRetry}
    />
  );
}
