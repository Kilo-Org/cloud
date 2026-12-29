import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';

import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import {
  Bot,
  Cloud,
  GitBranch,
  type LucideProps,
  RotateCcw,
  Shield,
  Workflow,
} from '@/components/ui/icons';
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

import {
  computeFeatureAdoptionProgress,
  type FeatureAdoptionCheck,
  featureAdoptionHref,
  type FeatureAdoptionKey,
  featureAdoptionRowCopy,
} from './feature-adoption';
import { selectUsageErrorView } from './usage-error-view';

const FEATURE_ADOPTION_ICONS = {
  'source-control-integration': GitBranch,
  'code-reviewer': Bot,
  'security-agent': Shield,
  'team-integration': Workflow,
  'cloud-agent-used': Cloud,
} satisfies Record<FeatureAdoptionKey, ComponentType<LucideProps>>;

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;

const PROGRESS_BAR_HEIGHT = 8;

type OrgFeatureAdoptionViewProps = Readonly<{
  organizationId: string;
  data: { readonly checks: readonly FeatureAdoptionCheck[] } | undefined;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
}>;

function FeatureAdoptionProgressBar({
  percent,
  accessibilityLabel,
}: Readonly<{ percent: number; accessibilityLabel: string }>) {
  const colors = useThemeColors();
  const mirrored = I18nManager.isRTL;
  return (
    <View
      className="w-full"
      accessible
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now: percent }}
      accessibilityLabel={accessibilityLabel}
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
        {percent > 0 && (
          <Rect
            x={mirrored ? 100 - percent : 0}
            y={0}
            width={percent}
            height={100}
            fill={colors.good}
          />
        )}
      </Svg>
    </View>
  );
}

function FeatureAdoptionLoading() {
  return (
    <>
      <Card>
        <View className="flex-row items-start justify-between gap-3">
          <View className="min-w-0 flex-1 gap-1">
            <Skeleton className="h-5 w-16 rounded-md bg-muted-soft" />
            <Skeleton className="h-5 w-48 max-w-full rounded-md bg-muted-soft" />
          </View>
          <View className="items-end gap-1">
            <Skeleton className="h-8 w-12 rounded-md bg-muted-soft" />
            <Skeleton className="h-4 w-16 rounded-md bg-muted-soft" />
          </View>
        </View>
        <Skeleton className="h-2 w-full rounded-full bg-muted-soft" />
      </Card>
      <RowGroup leadingTile>
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} tile subtitle lines={3} rowFrame />
        ))}
      </RowGroup>
    </>
  );
}

/**
 * The enterprise Feature adoption checklist: the progress card above a
 * grouped list of the five organization features, each row opening its native
 * destination. The connected section owns the query; the fixture renders this
 * view with fixed data for each state.
 */
export function OrgFeatureAdoptionView({
  organizationId,
  data,
  error,
  isFetching,
  onRetry,
}: OrgFeatureAdoptionViewProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const selectedError = error === null || error === undefined ? null : selectUsageErrorView(error);
  // A retryable refresh failure keeps the loaded checklist on screen; a
  // terminal refusal replaces it.
  const errorView =
    selectedError !== null && (data === undefined || !selectedError.showRetry)
      ? selectedError
      : null;
  const loading = errorView === null && data === undefined;
  const checks = data?.checks ?? [];
  const empty = errorView === null && !loading && checks.length === 0;

  if (errorView !== null) {
    const retryLabel = t('common.retry');
    return (
      <Section label={t('usage.featureAdoption.title')}>
        <Card>
          <QueryError
            variant={errorView.variant}
            action={
              errorView.showRetry ? (
                <StateAction
                  label={retryLabel}
                  icon={RotateCcw}
                  onPress={onRetry}
                  loading={isFetching}
                  emphasis="quiet"
                  accessibilityLabel={retryLabel}
                />
              ) : undefined
            }
            isRetrying={isFetching}
            placement="static"
          />
        </Card>
      </Section>
    );
  }

  if (loading) {
    return (
      <Section label={t('usage.featureAdoption.title')}>
        <FeatureAdoptionLoading />
      </Section>
    );
  }

  if (empty) {
    return (
      <Section label={t('usage.featureAdoption.title')}>
        <Card>
          <EmptyState
            icon={GitBranch}
            title={t('usage.featureAdoption.emptyTitle')}
            description={t('usage.featureAdoption.emptyDescription')}
            placement="static"
          />
        </Card>
      </Section>
    );
  }

  const progress = computeFeatureAdoptionProgress(checks);
  return (
    <Section label={t('usage.featureAdoption.title')}>
      <Card>
        <View className="flex-row items-start justify-between gap-3">
          <View className="min-w-0 flex-1 gap-1">
            <View className="flex-row flex-wrap items-center gap-2">
              <View className="rounded-full border border-border bg-secondary px-2 py-0.5">
                <Text variant="caption" className="text-foreground">
                  {t('organization.hub.planEnterprise')}
                </Text>
              </View>
            </View>
            <Text variant="muted">{t('usage.featureAdoption.subtitle')}</Text>
          </View>
          <View className="items-end">
            <Text variant="figure">{`${progress.adoptedCount}/${progress.totalCount}`}</Text>
            <Text variant="caption">{t('usage.featureAdoption.adoptedLabel')}</Text>
          </View>
        </View>
        <FeatureAdoptionProgressBar
          percent={progress.percent}
          accessibilityLabel={t('usage.featureAdoption.progressA11y', {
            percent: progress.percent,
          })}
        />
      </Card>
      <RowGroup leadingTile>
        {checks.map(check => {
          const copy = featureAdoptionRowCopy(t, check);
          return (
            <RowFrame
              key={check.key}
              icon={FEATURE_ADOPTION_ICONS[check.key]}
              iconTint={check.adopted ? toneColor('good') : NEUTRAL_TINT}
              title={copy.title}
              subtitle={{ text: copy.description, numberOfLines: 1 }}
              secondSubtitle={{ text: `${copy.status} · ${copy.action}` }}
              trailing={{ kind: 'chevron' }}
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

/**
 * The connected feature adoption section. The backend procedure is available
 * on Enterprise organizations only, so the screen renders this section only
 * for those scopes.
 */
export function OrgFeatureAdoptionSection({
  organizationId,
  hideUntilEnterpriseConfirmed = false,
}: Readonly<{ organizationId: string; hideUntilEnterpriseConfirmed?: boolean }>) {
  const trpc = useTRPC();
  const query = useQuery({
    ...trpc.organizations.usageDetails.getFeatureAdoption.queryOptions({ organizationId }),
    ...SETTLE_WHILE_OFFLINE,
  });
  // An inherited child carries no plan in the organization list, so the client
  // cannot know up front whether the backend will allow feature adoption for
  // that child. Wait for the allowed read instead of flashing a refusal.
  if (hideUntilEnterpriseConfirmed && query.data === undefined) {
    return null;
  }
  return (
    <OrgFeatureAdoptionView
      organizationId={organizationId}
      data={query.data}
      error={query.error}
      isFetching={query.isFetching}
      onRetry={() => {
        void query.refetch();
      }}
    />
  );
}
