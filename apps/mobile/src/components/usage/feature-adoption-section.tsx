import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { Card } from '@/components/ui/card';
import { Bot, Cloud, type LucideIcon, Plug, Shield, Workflow } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { NEUTRAL_TINT, toneColor } from '@/lib/agent-color';
import { useOrgFeatureAdoption } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import {
  FEATURE_ADOPTION_COPY_KEYS,
  type FeatureAdoption,
  type FeatureAdoptionKey,
  featureAdoptionSummary,
  resolveFeatureAdoptionDestination,
} from './feature-adoption';
import { selectUsageErrorView, type UsageErrorView } from './usage-error-view';

const PROGRESS_HEIGHT = 8;
const SKELETON_ROWS = [0, 1, 2, 3, 4];
const SUMMARY_SKELETON_CLASS = 'bg-muted-soft';
const TRAILING_PERIOD_PATTERN = /[.\u06D4\u3002]+$/u;

const ERROR_TITLE_KEYS = {
  permission: 'common.accessDenied',
  'not-found': 'common.notFound',
  server: 'queryError.serverTitle',
  timeout: 'queryError.timeoutTitle',
} as const satisfies Readonly<Record<UsageErrorView['variant'], string>>;

const FEATURE_ICONS = {
  'source-control-integration': Plug,
  'code-reviewer': Bot,
  'security-agent': Shield,
  'team-integration': Workflow,
  'cloud-agent-used': Cloud,
} satisfies Readonly<Record<FeatureAdoptionKey, LucideIcon>>;

type FeatureAdoptionViewProps = Readonly<{
  organizationId: string;
  data: FeatureAdoption | undefined;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
}>;

/**
 * The organization's feature adoption summary and five-item checklist. The
 * view owns its loading, empty, error and happy states so the route fixture
 * can render each fixed state without a backend.
 */
export function FeatureAdoptionView({
  organizationId,
  data,
  error,
  isFetching,
  onRetry,
}: FeatureAdoptionViewProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const colors = useThemeColors();
  const mirrored = I18nManager.isRTL;

  const selectedError = error == null ? null : selectUsageErrorView(error);
  // A retryable background refetch failure keeps the rows already on screen;
  // a terminal failure replaces them.
  const errorView =
    selectedError !== null && (data === undefined || !selectedError.showRetry)
      ? selectedError
      : null;
  const loading = errorView === null && data === undefined;

  if (errorView !== null) {
    return (
      <Section label={t('usage.featureAdoption.title')}>
        <QueryError
          variant={errorView.variant}
          title={t(ERROR_TITLE_KEYS[errorView.variant]).replace(TRAILING_PERIOD_PATTERN, '')}
          onRetry={errorView.showRetry ? onRetry : undefined}
          isRetrying={isFetching}
          placement="top"
        />
      </Section>
    );
  }

  if (loading) {
    return (
      <Section label={t('usage.featureAdoption.title')}>
        <Card>
          <View className="flex-row items-start justify-between gap-3">
            <View className="min-w-0 flex-1 gap-2">
              <Skeleton className={cn('h-5 w-20', SUMMARY_SKELETON_CLASS)} />
              <Skeleton className={cn('h-4 w-56 max-w-full', SUMMARY_SKELETON_CLASS)} />
              <Skeleton className={cn('h-4 w-40 max-w-full', SUMMARY_SKELETON_CLASS)} />
            </View>
            <View className="shrink-0 items-end gap-1">
              <Skeleton className={cn('h-8 w-14', SUMMARY_SKELETON_CLASS)} />
              <Skeleton className={cn('h-4 w-20', SUMMARY_SKELETON_CLASS)} />
            </View>
          </View>
          <Skeleton className={cn('h-2 w-full rounded-full', SUMMARY_SKELETON_CLASS)} />
        </Card>
        <RowGroup leadingTile>
          {SKELETON_ROWS.map(row => (
            <RowSkeleton key={row} tile subtitle lines={3} rowFrame trailing="chevron" footer />
          ))}
        </RowGroup>
      </Section>
    );
  }

  const checks = data?.checks ?? [];
  const summary = featureAdoptionSummary(checks);
  const summaryCard = (
    <Card>
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1 gap-2">
          <View className="flex-row flex-wrap items-center gap-2">
            <View className="rounded-full border border-border bg-secondary px-2 py-0.5">
              <Text variant="caption" className="text-foreground">
                {t('organizationModelAccess.enterpriseOnlyTitle')}
              </Text>
            </View>
          </View>
          <Text variant="muted">{t('usage.featureAdoption.description')}</Text>
        </View>
        <View className="shrink-0 items-end gap-1">
          <Text variant="figure">{`${summary.adoptedCount}/${summary.totalCount}`}</Text>
          <Text variant="caption">{t('usage.featureAdoption.featuresAdopted')}</Text>
        </View>
      </View>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={t('usage.featureAdoption.progressA11y', { percent: summary.percent })}
        accessibilityValue={{ min: 0, max: 100, now: summary.percent }}
      >
        <Svg
          width="100%"
          height={PROGRESS_HEIGHT}
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          accessibilityElementsHidden
          importantForAccessibility="no"
        >
          <Rect x={0} y={0} width={100} height={100} fill={colors.ringTrack} />
          <Rect
            x={mirrored ? 100 - summary.percent : 0}
            y={0}
            width={summary.percent}
            height={100}
            fill={colors.good}
          />
        </Svg>
      </View>
    </Card>
  );

  if (checks.length === 0) {
    return (
      <Section label={t('usage.featureAdoption.title')}>
        {summaryCard}
        <EmptyState
          icon={Plug}
          title={t('usage.featureAdoption.emptyTitle')}
          description={t('usage.featureAdoption.emptyDescription')}
          placement="top"
        />
      </Section>
    );
  }

  return (
    <Section label={t('usage.featureAdoption.title')}>
      {summaryCard}
      <RowGroup leadingTile>
        {checks.map(check => {
          const copy = FEATURE_ADOPTION_COPY_KEYS[check.key];
          return (
            <RowFrame
              key={check.key}
              icon={FEATURE_ICONS[check.key]}
              iconTint={check.adopted ? toneColor('good') : NEUTRAL_TINT}
              title={t(copy.titleKey)}
              subtitle={{ text: t(copy.descriptionKey), numberOfLines: 2 }}
              footer={
                <View className="mt-2 flex-row flex-wrap">
                  <View
                    className={cn(
                      'rounded-full px-2 py-0.5',
                      check.adopted ? 'bg-good-tile-bg' : 'bg-hair-soft'
                    )}
                  >
                    <Text variant="caption" className={check.adopted ? 'text-good' : undefined}>
                      {t(check.adopted ? copy.adoptedKey : copy.notAdoptedKey)}
                    </Text>
                  </View>
                </View>
              }
              trailing={{ kind: 'node', node: <RowChevron /> }}
              onPress={() => {
                router.push(
                  resolveFeatureAdoptionDestination(check.key, organizationId, check.adopted)
                );
              }}
            />
          );
        })}
      </RowGroup>
    </Section>
  );
}

/**
 * Connected feature adoption section for one Enterprise organization. The
 * organization usage screen mounts it only on the Enterprise plan so every
 * other plan never issues a guaranteed-FORBIDDEN read.
 */
export function FeatureAdoptionSection({ organizationId }: Readonly<{ organizationId: string }>) {
  const query = useOrgFeatureAdoption(organizationId);
  return (
    <FeatureAdoptionView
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
