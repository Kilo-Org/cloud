/* eslint-disable max-lines -- the report's summary, stacked timeline, distribution and query share one native section */
import { useQuery } from '@tanstack/react-query';
import { Fragment, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import {
  ChevronDown,
  ChevronUp,
  CircleDot,
  Gauge,
  LineChart,
  type LucideIcon,
  MinusCircle,
  RotateCcw,
  Users,
  Zap,
} from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SEGMENTED_FRAME_HEIGHT_CLASS, SegmentedControl } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatCalendarDate, formatNumber, formatPercent, UNMEASURED_VALUE } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

import {
  type AIAdoptionChartPoint,
  aiAdoptionDateRange,
  type AIAdoptionHistogramBucket,
  type AIAdoptionTimeseries,
  buildAIAdoptionHistogram,
  latestAIAdoptionScore,
  normalizeAIAdoptionPoints,
  roundAIAdoptionDateRange,
  sortAIAdoptionUserScores,
} from './ai-adoption';
import { selectUsageErrorView } from './usage-error-view';

const PLOT_HEIGHT = 120;
const SCORE_BAR_HEIGHT = 7;
const MIN_BAR_HEIGHT = 1.5;
const SKELETON_TREND_ROWS = [0, 1, 2, 3];
const HISTOGRAM_BUCKET_COUNT = 20;
const AI_ADOPTION_STALE_TIME_MS = 20 * 60 * 1000;
const AI_ADOPTION_UNAVAILABLE_STALE_TIME_MS = 60 * 1000;

type AdoptionView = 'timeline' | 'distribution';
type TrendKey = 'total' | 'frequency' | 'depth' | 'coverage';
type AIAdoptionWeeklyTrends = NonNullable<AIAdoptionTimeseries['weeklyTrends']>;

const VIEW_OPTIONS = [
  { value: 'timeline', labelKey: 'usage.aiAdoption.viewTimeline' },
  { value: 'distribution', labelKey: 'usage.aiAdoption.viewDistribution' },
] as const;

const TREND_META = {
  total: { icon: CircleDot, labelKey: 'usage.aiAdoption.trendTotal' },
  frequency: { icon: Zap, labelKey: 'usage.aiAdoption.trendFrequency' },
  depth: { icon: Gauge, labelKey: 'usage.aiAdoption.trendDepth' },
  coverage: { icon: Users, labelKey: 'usage.aiAdoption.trendCoverage' },
} as const satisfies Record<TrendKey, { icon: LucideIcon; labelKey: string }>;

const TREND_DIRECTION_META = {
  up: { icon: ChevronUp, colorKey: 'good' },
  down: { icon: ChevronDown, colorKey: 'destructive' },
  neutral: { icon: MinusCircle, colorKey: 'mutedForeground' },
} as const satisfies Record<
  'up' | 'down' | 'neutral',
  { icon: LucideIcon; colorKey: 'good' | 'destructive' | 'mutedForeground' }
>;

function ScoreBar({ score, label }: Readonly<{ score: number; label: string }>) {
  const colors = useThemeColors();
  const clamped = Math.max(0, Math.min(100, score));
  const fillX = I18nManager.isRTL ? 100 - clamped : 0;

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: clamped }}
      className="overflow-hidden rounded-full"
    >
      <Svg
        width="100%"
        height={SCORE_BAR_HEIGHT}
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        accessibilityElementsHidden
        importantForAccessibility="no"
      >
        <Rect x={0} y={0} width={100} height={100} fill={colors.ringTrack} />
        {clamped > 0 ? (
          <Rect x={fillX} y={0} width={clamped} height={100} fill={colors.good} />
        ) : null}
      </Svg>
    </View>
  );
}

function ScoreCard({ score }: Readonly<{ score: number | null }>) {
  const { t, i18n } = useTranslation();
  const scoreText = score === null ? UNMEASURED_VALUE : formatPercent(score, i18n.language);

  return (
    <Card>
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text variant="heading">{t('usage.aiAdoption.heading')}</Text>
          <Text variant="muted">{t('usage.aiAdoption.description')}</Text>
        </View>
        <View className="shrink-0 items-end gap-0.5">
          <Text variant="figure">{scoreText}</Text>
          <Text variant="caption">{t('usage.aiAdoption.currentScore')}</Text>
        </View>
      </View>
      {score === null ? null : (
        <ScoreBar score={score} label={t('usage.aiAdoption.progressA11y', { score: scoreText })} />
      )}
    </Card>
  );
}

function TrendRow({
  metric,
  trend,
}: Readonly<{
  metric: TrendKey;
  trend: AIAdoptionWeeklyTrends[TrendKey];
}>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const meta = TREND_META[metric];
  const direction = TREND_DIRECTION_META[trend.trend];
  const DirectionIcon = direction.icon;
  const changeText =
    trend.change > 0
      ? `+${formatPercent(trend.change, i18n.language)}`
      : formatPercent(trend.change, i18n.language);
  const metricLabel = t(meta.labelKey);
  const Icon = meta.icon;

  return (
    <RowFrame
      icon={Icon}
      title={metricLabel}
      trailing={{
        kind: 'node',
        node: (
          <View className="flex-row items-center gap-1">
            <DirectionIcon size={16} color={colors[direction.colorKey]} />
            <Text variant="default">{changeText}</Text>
          </View>
        ),
      }}
      accessibilityLabel={t('usage.aiAdoption.trendA11y', {
        metric: metricLabel,
        change: changeText,
      })}
      testID={`ai-adoption-trend-${metric}`}
    />
  );
}

function TimelineChart({
  points,
  weeklyTrends,
}: Readonly<{
  points: readonly AIAdoptionChartPoint[];
  weeklyTrends: AIAdoptionWeeklyTrends | null;
}>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const step = 100 / Math.max(points.length, 1);
  const barWidth = step * 0.64;
  const mirrored = I18nManager.isRTL;
  const first = points[0]?.date;
  const last = points.at(-1)?.date;

  return (
    <View className="gap-3">
      <Card
        accessible
        accessibilityRole="image"
        accessibilityLabel={t('usage.aiAdoption.timelineA11y')}
      >
        <Svg
          width="100%"
          height={PLOT_HEIGHT}
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          accessibilityElementsHidden
          importantForAccessibility="no"
        >
          {points.map((point, index) => {
            if (
              point.frequency === null ||
              point.depth === null ||
              point.coverage === null ||
              point.total === null
            ) {
              return null;
            }
            const left = index * step + (step - barWidth) / 2;
            const x = mirrored ? 100 - left - barWidth : left;
            const frequency = Math.max(0, Math.min(100, point.frequency));
            const depth = Math.max(0, Math.min(100 - frequency, point.depth));
            const coverage = Math.max(0, Math.min(100 - frequency - depth, point.coverage));
            return (
              <Fragment key={point.datetime}>
                {frequency > 0 ? (
                  <Rect
                    x={x}
                    y={100 - frequency}
                    width={barWidth}
                    height={frequency}
                    fill={colors.info}
                  />
                ) : null}
                {depth > 0 ? (
                  <Rect
                    x={x}
                    y={100 - frequency - depth}
                    width={barWidth}
                    height={depth}
                    fill={colors.good}
                  />
                ) : null}
                {coverage > 0 ? (
                  <Rect
                    x={x}
                    y={100 - frequency - depth - coverage}
                    width={barWidth}
                    height={coverage}
                    fill={colors.warn}
                  />
                ) : null}
              </Fragment>
            );
          })}
          <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
        </Svg>
      </Card>
      {first === undefined || last === undefined ? null : (
        <View className="flex-row justify-between">
          <Text variant="caption">{formatCalendarDate(first, i18n.language)}</Text>
          {last === first ? null : (
            <Text variant="caption">{formatCalendarDate(last, i18n.language)}</Text>
          )}
        </View>
      )}
      {weeklyTrends === null || points.length < 7 ? null : (
        <RowGroup leadingTile>
          {(['total', 'frequency', 'depth', 'coverage'] as const).map(metric => (
            <TrendRow key={metric} metric={metric} trend={weeklyTrends[metric]} />
          ))}
        </RowGroup>
      )}
    </View>
  );
}

function DistributionChart({
  userScores,
}: Readonly<{ userScores: AIAdoptionTimeseries['userScores'] }>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const histogram = useMemo(() => buildAIAdoptionHistogram(userScores), [userScores]);
  const sortedScores = useMemo(() => sortAIAdoptionUserScores(userScores), [userScores]);
  const toneColors = {
    danger: colors.destructive,
    warn: colors.warn,
    info: colors.info,
    good: colors.good,
    success: colors.agentCloud,
  } satisfies Record<AIAdoptionHistogramBucket['tone'], string>;
  const step = 100 / HISTOGRAM_BUCKET_COUNT;
  const barWidth = step * 0.72;
  const mirrored = I18nManager.isRTL;
  let peak = 0;
  for (const bucket of histogram) {
    peak = Math.max(peak, bucket.count);
  }
  const maxCount = Math.max(peak, 1);

  return (
    <View className="gap-3">
      <Card
        accessible
        accessibilityRole="image"
        accessibilityLabel={t('usage.aiAdoption.distributionA11y')}
      >
        <Text variant="heading">{t('usage.aiAdoption.distributionHeading')}</Text>
        <Svg
          width="100%"
          height={PLOT_HEIGHT}
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          accessibilityElementsHidden
          importantForAccessibility="no"
        >
          {histogram.map((bucket, index) => {
            if (bucket.count <= 0) {
              return null;
            }
            const height = Math.max((bucket.count / maxCount) * 100, MIN_BAR_HEIGHT);
            const left = index * step + (step - barWidth) / 2;
            const x = mirrored ? 100 - left - barWidth : left;
            return (
              <Rect
                key={bucket.range}
                x={x}
                y={100 - height}
                width={barWidth}
                height={height}
                fill={toneColors[bucket.tone]}
              />
            );
          })}
          <Rect x={0} y={99.6} width={100} height={0.4} fill={colors.ringTrack} />
        </Svg>
        <View className="flex-row justify-between">
          <Text variant="caption">{formatPercent(histogram[0]?.min ?? 0, i18n.language)}</Text>
          <Text variant="caption">
            {formatPercent(histogram.at(-1)?.max ?? 100, i18n.language)}
          </Text>
        </View>
      </Card>
      <Text variant="heading">{t('usage.aiAdoption.userScoresHeading')}</Text>
      <RowGroup>
        {sortedScores.map((user, index) => (
          <RowFrame
            key={`${index}-${user.total}`}
            title={t('usage.aiAdoption.userLabel', { index: index + 1 })}
            subtitle={{
              text: t('usage.aiAdoption.userBreakdown', {
                frequency: formatNumber(user.frequency, i18n.language, {
                  maximumFractionDigits: 1,
                }),
                depth: formatNumber(user.depth, i18n.language, { maximumFractionDigits: 1 }),
                coverage: formatNumber(user.coverage, i18n.language, {
                  maximumFractionDigits: 1,
                }),
              }),
              numberOfLines: 2,
            }}
            trailing={{
              kind: 'value',
              text: formatPercent(user.total, i18n.language),
              face: 'numeric',
            }}
            testID={`ai-adoption-user-${index + 1}`}
          />
        ))}
      </RowGroup>
    </View>
  );
}

function LoadingReport() {
  return (
    <>
      <Card>
        <View className="flex-row items-start justify-between gap-3">
          <View className="min-w-0 flex-1 gap-1">
            <Skeleton className="h-4 w-32 bg-muted-soft" />
            <Skeleton className="h-3 w-full bg-muted-soft" />
          </View>
          <Skeleton className="h-7 w-16 bg-muted-soft" />
        </View>
      </Card>
      <Skeleton className={cn(SEGMENTED_FRAME_HEIGHT_CLASS, 'w-full rounded-lg bg-muted-soft')} />
      <Card>
        <Skeleton className="h-32 w-full rounded-lg bg-muted-soft" />
      </Card>
      <RowGroup leadingTile>
        {SKELETON_TREND_ROWS.map(index => (
          <RowSkeleton key={index} tile lines={1} rowFrame />
        ))}
      </RowGroup>
    </>
  );
}

type AIAdoptionViewProps = Readonly<{
  data: AIAdoptionTimeseries | undefined;
  error: unknown;
  isPending: boolean;
  isFetching: boolean;
  onRetry: () => void;
  initialView?: AdoptionView;
}>;

export function AIAdoptionView({
  data,
  error,
  isPending,
  isFetching,
  onRetry,
  initialView = 'timeline',
}: AIAdoptionViewProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<AdoptionView>(initialView);

  if (isPending) {
    return (
      <Section label={t('usage.aiAdoption.title')}>
        <LoadingReport />
      </Section>
    );
  }

  const selectedError = error == null ? null : selectUsageErrorView(error);
  const errorView =
    selectedError !== null && (data === undefined || !selectedError.showRetry)
      ? selectedError
      : null;
  if (errorView !== null) {
    return (
      <Section label={t('usage.aiAdoption.title')}>
        <QueryError
          variant={errorView.variant}
          onRetry={errorView.showRetry ? onRetry : undefined}
          isRetrying={isFetching}
          placement="top"
          compact
        />
      </Section>
    );
  }

  if (data?.unavailable === true) {
    return (
      <Section label={t('usage.aiAdoption.title')}>
        <EmptyState
          icon={LineChart}
          title={t('usage.aiAdoption.unavailableTitle')}
          description={t('usage.aiAdoption.unavailableDescription')}
          placement="top"
          align="start"
          action={
            <StateAction
              label={t('common.retry')}
              icon={RotateCcw}
              onPress={onRetry}
              loading={isFetching}
              emphasis="quiet"
            />
          }
        />
      </Section>
    );
  }

  const points = normalizeAIAdoptionPoints(data?.timeseries ?? []);
  const currentScore = latestAIAdoptionScore(points);
  const empty = data?.isNewOrganization === true || points.length === 0 || currentScore === null;
  if (empty) {
    return (
      <Section label={t('usage.aiAdoption.title')}>
        <EmptyState
          icon={LineChart}
          title={t('usage.aiAdoption.emptyTitle')}
          description={t('usage.aiAdoption.emptyDescription')}
          placement="top"
          align="start"
        />
      </Section>
    );
  }

  const viewOptions = VIEW_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));
  const userScores = data?.userScores ?? [];
  const weeklyTrends = data?.weeklyTrends ?? null;
  let body = <TimelineChart points={points} weeklyTrends={weeklyTrends} />;
  if (view === 'distribution') {
    body =
      userScores.length === 0 ? (
        <EmptyState
          icon={Users}
          title={t('usage.aiAdoption.distributionEmptyTitle')}
          description={t('usage.aiAdoption.distributionEmptyDescription')}
          placement="top"
          align="start"
        />
      ) : (
        <DistributionChart userScores={userScores} />
      );
  }

  return (
    <Section label={t('usage.aiAdoption.title')}>
      <ScoreCard score={currentScore} />
      <SegmentedControl
        options={viewOptions}
        value={view}
        onChange={setView}
        accessibilityLabel={t('usage.aiAdoption.viewPicker')}
        semantics="tabs"
      />
      {body}
    </Section>
  );
}

function useAIAdoptionQuery(organizationId: string) {
  const trpc = useTRPC();
  const range = useMemo(() => roundAIAdoptionDateRange(aiAdoptionDateRange(new Date())), []);
  return useQuery(
    trpc.organizations.usageDetails.getAIAdoptionTimeseries.queryOptions(
      { organizationId, ...range },
      {
        ...SETTLE_WHILE_OFFLINE,
        staleTime: query =>
          query.state.data?.unavailable
            ? AI_ADOPTION_UNAVAILABLE_STALE_TIME_MS
            : AI_ADOPTION_STALE_TIME_MS,
        trpc: { context: { skipBatch: true } },
      }
    )
  );
}

export function AIAdoptionSection({ organizationId }: Readonly<{ organizationId: string }>) {
  const query = useAIAdoptionQuery(organizationId);

  return (
    <AIAdoptionView
      data={query.data}
      error={query.isError ? query.error : null}
      isPending={query.isPending}
      isFetching={query.isFetching}
      onRetry={() => {
        void query.refetch();
      }}
    />
  );
}
