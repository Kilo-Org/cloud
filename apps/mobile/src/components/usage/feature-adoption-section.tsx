import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { Bot, Cloud, LineChart, Link2, type LucideIcon, Shield } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { NEUTRAL_TINT, toneColor } from '@/lib/agent-color';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

import {
  type FeatureAdoptionCheck,
  featureAdoptionHref,
  type FeatureAdoptionKey,
  summarizeFeatureAdoption,
} from './feature-adoption';
import { selectUsageErrorView } from './usage-error-view';

const SKELETON_ROWS = [0, 1, 2, 3, 4];
const PROGRESS_BAR_HEIGHT = 7;

type FeatureAdoptionRowMeta = Readonly<{
  icon: LucideIcon;
  titleKey: string;
  descriptionKey: string;
  adoptedLabelKey: string;
  notAdoptedLabelKey: string;
}>;

const FEATURE_ADOPTION_ROWS = {
  'source-control-integration': {
    icon: Link2,
    titleKey: 'usage.featureAdoption.sourceControlTitle',
    descriptionKey: 'usage.featureAdoption.sourceControlDescription',
    adoptedLabelKey: 'common.connected',
    notAdoptedLabelKey: 'common.notConnected',
  },
  'code-reviewer': {
    icon: Bot,
    titleKey: 'common.codeReviewer',
    descriptionKey: 'usage.featureAdoption.codeReviewerDescription',
    adoptedLabelKey: 'common.enabled',
    notAdoptedLabelKey: 'usage.featureAdoption.notEnabled',
  },
  'security-agent': {
    icon: Shield,
    titleKey: 'common.securityAgent',
    descriptionKey: 'usage.featureAdoption.securityAgentDescription',
    adoptedLabelKey: 'common.enabled',
    notAdoptedLabelKey: 'usage.featureAdoption.notEnabled',
  },
  'team-integration': {
    icon: Link2,
    titleKey: 'usage.featureAdoption.teamWorkflowTitle',
    descriptionKey: 'usage.featureAdoption.teamWorkflowDescription',
    adoptedLabelKey: 'common.connected',
    notAdoptedLabelKey: 'common.notConnected',
  },
  'cloud-agent-used': {
    icon: Cloud,
    titleKey: 'agentChat.instancePicker.cloudAgent',
    descriptionKey: 'usage.featureAdoption.cloudAgentDescription',
    adoptedLabelKey: 'organization.billing.seatsInUse',
    notAdoptedLabelKey: 'usage.featureAdoption.notUsed',
  },
} as const satisfies Record<FeatureAdoptionKey, FeatureAdoptionRowMeta>;

type FeatureAdoptionProgressProps = Readonly<{
  percent: number;
  accessibilityLabel: string;
}>;

function FeatureAdoptionProgress({ percent, accessibilityLabel }: FeatureAdoptionProgressProps) {
  const colors = useThemeColors();
  const clampedPercent = Math.max(0, Math.min(100, percent));
  const fillX = I18nManager.isRTL ? 100 - clampedPercent : 0;

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: clampedPercent }}
      className="overflow-hidden rounded-full"
    >
      <Svg
        width="100%"
        height={PROGRESS_BAR_HEIGHT}
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        accessibilityElementsHidden
        importantForAccessibility="no"
      >
        <Rect x={0} y={0} width={100} height={100} fill={colors.ringTrack} />
        {clampedPercent > 0 ? (
          <Rect x={fillX} y={0} width={clampedPercent} height={100} fill={colors.good} />
        ) : null}
      </Svg>
    </View>
  );
}

type FeatureAdoptionViewProps = Readonly<{
  organizationId: string;
  checks: readonly FeatureAdoptionCheck[] | undefined;
  error: unknown;
  isPending: boolean;
  isFetching: boolean;
  onRetry: () => void;
}>;

export function FeatureAdoptionView({
  organizationId,
  checks,
  error,
  isPending,
  isFetching,
  onRetry,
}: FeatureAdoptionViewProps) {
  const { t } = useTranslation();
  const router = useRouter();

  if (isPending) {
    return (
      <Section label={t('usage.featureAdoption.title')}>
        <Card>
          <View className="flex-row items-start justify-between gap-3">
            <View className="min-w-0 flex-1 gap-1">
              <Skeleton className="h-3 w-20 bg-muted-soft" />
              <Skeleton className="h-4 w-full bg-muted-soft" />
            </View>
            <View className="shrink-0 items-end gap-1">
              <Skeleton className="h-7 w-12 bg-muted-soft" />
              <Skeleton className="h-3 w-24 bg-muted-soft" />
            </View>
          </View>
          <Skeleton className="h-2 w-full rounded-full bg-muted-soft" />
        </Card>
        <RowGroup leadingTile>
          {SKELETON_ROWS.map(index => (
            <RowSkeleton key={index} tile lines={3} rowFrame />
          ))}
        </RowGroup>
      </Section>
    );
  }

  if (error != null) {
    const errorView = selectUsageErrorView(error);
    return (
      <Section label={t('usage.featureAdoption.title')}>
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

  const list = checks ?? [];
  if (list.length === 0) {
    return (
      <Section label={t('usage.featureAdoption.title')}>
        <EmptyState
          icon={LineChart}
          title={t('usage.featureAdoption.emptyTitle')}
          description={t('usage.featureAdoption.emptyDescription')}
          placement="top"
          align="start"
        />
      </Section>
    );
  }

  const summary = summarizeFeatureAdoption(list);
  return (
    <Section label={t('usage.featureAdoption.title')}>
      <Card>
        <View className="flex-row items-start justify-between gap-3">
          <View className="min-w-0 flex-1 gap-1">
            <View className="self-start rounded-full border border-border bg-hair-soft px-2 py-0.5">
              <Text variant="caption">{t('organization.hub.planEnterprise')}</Text>
            </View>
            <Text variant="muted">{t('usage.featureAdoption.description')}</Text>
          </View>
          <View className="shrink-0 items-end gap-0.5">
            <Text variant="figure">{`${summary.adoptedCount}/${summary.totalCount}`}</Text>
            <Text variant="caption">{t('usage.featureAdoption.featuresAdopted')}</Text>
          </View>
        </View>
        <FeatureAdoptionProgress
          percent={summary.adoptionPercent}
          accessibilityLabel={t('usage.featureAdoption.progressA11y', {
            percent: summary.adoptionPercent,
          })}
        />
      </Card>
      <RowGroup leadingTile>
        {list.map(check => {
          const meta = FEATURE_ADOPTION_ROWS[check.key];
          const statusLabel = t(check.adopted ? meta.adoptedLabelKey : meta.notAdoptedLabelKey);
          return (
            <RowFrame
              key={check.key}
              icon={meta.icon}
              iconTint={check.adopted ? toneColor('good') : NEUTRAL_TINT}
              title={t(meta.titleKey)}
              titleBadge={
                <View
                  className={cn(
                    'rounded-full px-2 py-0.5',
                    check.adopted ? 'bg-good-tile-bg' : 'bg-hair-soft'
                  )}
                >
                  <Text variant="caption" className={check.adopted ? 'text-good' : undefined}>
                    {statusLabel}
                  </Text>
                </View>
              }
              subtitle={{
                text: t(meta.descriptionKey),
                numberOfLines: 2,
              }}
              trailing={{ kind: 'chevron' }}
              testID={`feature-adoption-${check.key}`}
              onPress={() => {
                router.push(featureAdoptionHref(check.key, organizationId));
              }}
            />
          );
        })}
      </RowGroup>
    </Section>
  );
}

function useFeatureAdoptionQuery(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.usageDetails.getFeatureAdoption.queryOptions(
      { organizationId },
      { ...SETTLE_WHILE_OFFLINE }
    )
  );
}

export function FeatureAdoptionSection({ organizationId }: Readonly<{ organizationId: string }>) {
  const query = useFeatureAdoptionQuery(organizationId);

  return (
    <FeatureAdoptionView
      organizationId={organizationId}
      checks={query.data?.checks}
      error={query.isError ? query.error : null}
      isPending={query.isPending}
      isFetching={query.isFetching}
      onRetry={() => {
        void query.refetch();
      }}
    />
  );
}
