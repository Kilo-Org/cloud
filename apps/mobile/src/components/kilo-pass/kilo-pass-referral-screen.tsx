/* eslint-disable max-lines -- the screen owns all four states, eligibility, totals, cap progress, and reward history in one cohesive view. */
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useQuery } from '@tanstack/react-query';

import { CenteredState } from '@/components/centered-state';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Sparkles } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { modalSheetSurfaceClass } from '@/lib/form-sheet';
import {
  getKiloPassReferralCapProgress,
  getKiloPassReferralEligibility,
  getKiloPassReferralRewardPresentation,
  getKiloPassReferralScreenState,
  getKiloPassReferralTotalTiles,
  type KiloPassReferralCapProgress,
  type KiloPassReferralRewardPresentation,
  type KiloPassReferralSummary,
} from '@/lib/kilo-pass/referrals';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

const STATUS_TONE_CLASS = {
  good: { pill: 'bg-good-tile-bg', text: 'text-good' },
  warn: { pill: 'bg-warn-tile-bg', text: 'text-warn' },
  muted: { pill: 'bg-secondary-fill', text: 'text-muted-foreground' },
  danger: { pill: 'bg-danger-tile-bg', text: 'text-destructive' },
} satisfies Record<
  KiloPassReferralRewardPresentation['statusTone'],
  { pill: string; text: string }
>;

function KiloPassReferralFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const router = useRouter();
  const surfaceClass = modalSheetSurfaceClass();
  return (
    <View className={cn('flex-1', surfaceClass)}>
      <SheetHeader
        title={t('kiloPass.referrals.title')}
        variant="close"
        topInset="android-window-top"
        surfaceClassName={surfaceClass}
        onDone={() => {
          router.back();
        }}
      />
      {children}
    </View>
  );
}

function KiloPassReferralLoadingScreen() {
  return (
    <KiloPassReferralFrame>
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-1">
          <Skeleton className="h-4 w-full rounded bg-muted-soft" />
          <Skeleton className="h-4 w-3/4 rounded bg-muted-soft" />
        </View>
        <Card>
          <Skeleton className="h-5 w-48 rounded bg-muted-soft" />
          <Skeleton className="h-4 w-full rounded bg-muted-soft" />
        </Card>
        <Card>
          <Skeleton className="h-5 w-36 rounded bg-muted-soft" />
          <Skeleton className="h-4 w-24 rounded bg-muted-soft" />
          <Skeleton className="h-2 w-full rounded-full bg-muted-soft" />
        </Card>
        <View className="gap-3">
          <SectionHeaderSkeleton />
          {[0, 1, 2].map(row => (
            <View key={row} className="flex-row gap-3">
              {[0, 1].map(tile => (
                <Card key={tile} className="flex-1">
                  <Skeleton className="h-6 w-16 rounded bg-muted-soft" />
                  <Skeleton className="h-3 w-20 rounded bg-muted-soft" />
                </Card>
              ))}
            </View>
          ))}
        </View>
        <View className="gap-3">
          <SectionHeaderSkeleton />
          <RowGroup>
            <RowSkeleton lines={3} />
            <RowSkeleton lines={3} />
          </RowGroup>
        </View>
      </DetailScreenScrollView>
    </KiloPassReferralFrame>
  );
}

function KiloPassReferralErrorScreen({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <KiloPassReferralFrame>
      <CenteredState>
        <View className="items-center gap-3 px-4">
          <Text className="text-center font-semibold text-foreground">
            {t('kiloPass.referrals.unavailable')}
          </Text>
          <Text variant="muted" className="text-center text-sm">
            {t('kiloPass.referrals.couldNotLoad')}
          </Text>
          <Button
            accessibilityLabel={t('kiloPass.referrals.retryLoading')}
            onPress={onRetry}
            variant="outline"
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        </View>
      </CenteredState>
    </KiloPassReferralFrame>
  );
}

function SummaryTile({
  label,
  value,
  testID,
}: Readonly<{ label: string; value: string; testID: string }>) {
  return (
    <Card
      className="flex-1"
      testID={testID}
      accessible
      accessibilityRole="text"
      accessibilityLabel={joinAccessibleName([label, value])}
    >
      <Text variant="stat" {...HIDDEN_LABEL_PROPS}>
        {value}
      </Text>
      <Text variant="caption" {...HIDDEN_LABEL_PROPS}>
        {label}
      </Text>
    </Card>
  );
}

function ReferrerCapCard({ progress }: Readonly<{ progress: KiloPassReferralCapProgress }>) {
  const { t } = useTranslation();
  const label = t('kiloPass.referrals.capProgressLabel');
  const valueLabel = t('kiloPass.referrals.capProgressValue', {
    granted: progress.grantedRewards,
    limit: progress.limit,
  });
  const accessibilityMax = progress.limit > 0 ? progress.limit : 1;
  const accessibilityNow =
    progress.limit > 0
      ? Math.min(progress.grantedRewards, progress.limit)
      : Number(progress.reached);
  return (
    <Card>
      <View className="gap-1">
        <Text variant="heading">{label}</Text>
        <Text variant="muted">{valueLabel}</Text>
      </View>
      <View
        accessible
        accessibilityLabel={joinAccessibleName([label, valueLabel])}
        accessibilityRole="progressbar"
        accessibilityValue={{
          min: 0,
          max: accessibilityMax,
          now: accessibilityNow,
        }}
        className="flex-row gap-1"
      >
        {Array.from({ length: progress.segmentCount }, (_, index) => {
          let fillClass = 'bg-muted-soft';
          if (index < progress.segments) {
            fillClass = progress.reached ? 'bg-warn' : 'bg-primary';
          }
          return <View key={index} className={cn('h-2 flex-1 rounded-full', fillClass)} />;
        })}
      </View>
    </Card>
  );
}

function CapReachedNotice({ progress }: Readonly<{ progress: KiloPassReferralCapProgress }>) {
  const { t } = useTranslation();
  return (
    <View className="gap-1 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-4">
      <Text variant="heading" className="text-warn">
        {t('kiloPass.referrals.capReachedTitle')}
      </Text>
      <Text variant="muted">
        {t('kiloPass.referrals.capReachedDescription', {
          granted: progress.grantedRewards,
          limit: progress.limit,
        })}
      </Text>
    </View>
  );
}

function RewardRow({ reward }: Readonly<{ reward: KiloPassReferralRewardPresentation }>) {
  return (
    <RowFrame testID={`referral-reward-${reward.id}`} className="items-start">
      <View className="min-w-0 flex-1 gap-1.5">
        <View className="flex-row items-center justify-between gap-2">
          <Text className="min-w-0 flex-1 font-medium text-foreground" numberOfLines={2}>
            {reward.roleLabel}
          </Text>
          <Text variant="mono" className="shrink-0">
            {reward.amountLabel}
          </Text>
        </View>
        <Text variant="caption">{reward.tierLabel}</Text>
        <View className="flex-row flex-wrap items-center gap-2">
          <View
            className={cn(
              'min-w-0 shrink rounded-full px-2 py-0.5',
              STATUS_TONE_CLASS[reward.statusTone].pill
            )}
          >
            <Text className={cn('text-xs font-medium', STATUS_TONE_CLASS[reward.statusTone].text)}>
              {reward.statusLabel}
            </Text>
          </View>
          <Text variant="caption" className="shrink-0">
            {reward.earnedLabel}
          </Text>
        </View>
        {reward.detailLabel ? <Text variant="caption">{reward.detailLabel}</Text> : null}
      </View>
    </RowFrame>
  );
}

function KiloPassReferralBody({ summary }: Readonly<{ summary: KiloPassReferralSummary }>) {
  const { t } = useTranslation();
  const eligibility = getKiloPassReferralEligibility(summary.subscriptionContext);
  const progress = getKiloPassReferralCapProgress(summary.referrerCap);
  const tiles = getKiloPassReferralTotalTiles(summary);
  const tileRows = [tiles.slice(0, 2), tiles.slice(2, 4), tiles.slice(4, 6)];
  const rewards = summary.rewards.map(reward => getKiloPassReferralRewardPresentation(reward));
  return (
    <KiloPassReferralFrame>
      <DetailScreenScrollView contentContainerClassName={SCREEN_BODY_CLASS}>
        <Text variant="muted" className="leading-[1.25rem]">
          {t('kiloPass.referrals.intro')}
        </Text>
        <Card>
          <Text variant="heading">{eligibility.title}</Text>
          <Text variant="muted">{eligibility.description}</Text>
          {eligibility.details ? <Text variant="caption">{eligibility.details}</Text> : null}
        </Card>
        {progress.reached ? <CapReachedNotice progress={progress} /> : null}
        <ReferrerCapCard progress={progress} />
        <Section label={t('kiloPass.referrals.summaryTitle')}>
          <Text variant="muted">{t('kiloPass.referrals.summaryDescription')}</Text>
          <View className="gap-3">
            {tileRows.map((row, index) => (
              <View key={index} className="flex-row gap-3">
                {row.map(tile => (
                  <SummaryTile
                    key={tile.id}
                    testID={`referral-tile-${tile.id}`}
                    label={tile.label}
                    value={tile.value}
                  />
                ))}
              </View>
            ))}
          </View>
        </Section>
        <Section label={t('kiloPass.referrals.historyTitle')}>
          {rewards.length === 0 ? (
            <EmptyState
              placement="top"
              align="start"
              inset="none"
              icon={Sparkles}
              title={t('kiloPass.referrals.historyEmptyTitle')}
              description={t('kiloPass.referrals.historyEmptyDescription')}
            />
          ) : (
            <RowGroup>
              {rewards.map(reward => (
                <RewardRow key={reward.id} reward={reward} />
              ))}
            </RowGroup>
          )}
        </Section>
      </DetailScreenScrollView>
    </KiloPassReferralFrame>
  );
}

export function KiloPassReferralScreen() {
  const trpc = useTRPC();
  const query = useQuery(trpc.kiloPass.getReferralRewardSummary.queryOptions());
  const state = getKiloPassReferralScreenState({
    summary: query.data,
    isError: query.isError,
    isPending: query.isPending,
  });
  if (state.kind === 'loading') {
    return <KiloPassReferralLoadingScreen />;
  }
  if (state.kind === 'error') {
    return (
      <KiloPassReferralErrorScreen
        onRetry={() => {
          void query.refetch();
        }}
      />
    );
  }
  return <KiloPassReferralBody summary={state.summary} />;
}
