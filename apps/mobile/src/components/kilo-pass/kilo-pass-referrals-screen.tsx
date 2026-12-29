import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CenteredState } from '@/components/centered-state';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { UserPlus } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { modalSheetSurfaceClass } from '@/lib/form-sheet';
import {
  formatKiloPassReferralDate,
  formatKiloPassReferralUsd,
  getKiloPassReferralEligibilityPresentation,
  getKiloPassReferralRewardStatusPresentation,
  getKiloPassReferralRoleLabel,
  getKiloPassReferralTierLabel,
  isReferrerCapReached,
  type KiloPassReferralReward,
  type KiloPassReferralRewardSummary,
  type KiloPassReferralSubscriptionContext,
} from '@/lib/kilo-pass/referrals';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

function KiloPassReferralsFrame({ children }: Readonly<{ children: ReactNode }>) {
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

function KiloPassReferralsLoadingScreen() {
  const { t } = useTranslation();
  return (
    <KiloPassReferralsFrame>
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        accessibilityLabel={t('kiloPass.referrals.loadingLabel')}
        accessibilityState={{ busy: true }}
      >
        <View className="gap-1">
          <Skeleton className="h-5 w-40 rounded" />
          <Skeleton className="h-4 w-56 rounded" />
        </View>
        <RowGroup>
          <RowSkeleton />
          <RowSkeleton />
        </RowGroup>
        {[0, 1].map(section => (
          <View key={section} className="gap-3">
            <SectionHeaderSkeleton />
            <RowGroup>
              <RowSkeleton />
              <RowSkeleton />
            </RowGroup>
          </View>
        ))}
      </DetailScreenScrollView>
    </KiloPassReferralsFrame>
  );
}

function KiloPassReferralsErrorScreen({ onRetry }: Readonly<{ onRetry: () => void }>) {
  const { t } = useTranslation();
  return (
    <KiloPassReferralsFrame>
      <CenteredState>
        <View className="items-center gap-3 px-4">
          <Text className="text-center font-semibold text-foreground">
            {t('kiloPass.referrals.errorTitle')}
          </Text>
          <Text variant="muted" className="text-center text-sm">
            {t('kiloPass.loadFailedRetry')}
          </Text>
          <Button accessibilityLabel={t('common.retry')} onPress={onRetry} variant="outline">
            <Text>{t('common.retry')}</Text>
          </Button>
        </View>
      </CenteredState>
    </KiloPassReferralsFrame>
  );
}

function KiloPassReferralEligibilityCard({
  subscriptionContext,
}: Readonly<{ subscriptionContext: KiloPassReferralSubscriptionContext }>) {
  const { t } = useTranslation();
  const presentation = getKiloPassReferralEligibilityPresentation(subscriptionContext);
  return (
    <Section label={t('kiloPass.referrals.eligibilityLabel')}>
      <RowGroup>
        <View className="gap-1.5 px-4 py-3">
          <Text variant="heading">{presentation.title}</Text>
          <Text variant="muted">{presentation.description}</Text>
        </View>
      </RowGroup>
    </Section>
  );
}

function KiloPassReferralCapNotice({
  referrerCap,
}: Readonly<{ referrerCap: KiloPassReferralRewardSummary['referrerCap'] }>) {
  const { t } = useTranslation();
  if (!isReferrerCapReached(referrerCap)) {
    return null;
  }
  return (
    <View className="gap-1.5 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-4">
      <Text className="font-medium text-warn">
        {t('kiloPass.referrals.referrerCapReachedTitle')}
      </Text>
      <Text variant="muted">
        {t('kiloPass.referrals.referrerCapReachedDescription', {
          granted: referrerCap.grantedRewards,
          limit: referrerCap.limit,
        })}
      </Text>
    </View>
  );
}

function KiloPassReferralRewardRow({ reward }: Readonly<{ reward: KiloPassReferralReward }>) {
  const { t } = useTranslation();
  const status = getKiloPassReferralRewardStatusPresentation(reward.status);
  const earnedOn = formatKiloPassReferralDate(reward.earnedAt) ?? reward.earnedAt;
  const appliedOn = formatKiloPassReferralDate(reward.appliedAt);
  const expiresOn = formatKiloPassReferralDate(reward.expiresAt);

  let timing = t('kiloPass.referrals.rewardEarned', { date: earnedOn });
  if (appliedOn) {
    timing = t('kiloPass.referrals.rewardApplied', { date: appliedOn });
  } else if (expiresOn) {
    timing = t('kiloPass.referrals.rewardExpires', { date: expiresOn });
  } else if (reward.status === 'review_required') {
    timing = t('kiloPass.referrals.rewardReviewRequired');
  }

  const statusLabel = ` · ${status.label}`;
  const caption = `${getKiloPassReferralTierLabel(reward.sourceTier)} · ${timing}`;

  return (
    <KvRow
      label={getKiloPassReferralRoleLabel(reward.role)}
      value={isolateLtrBidiText(formatKiloPassReferralUsd(reward.rewardAmountUsd))}
      valueFace="numeric"
      valueStatus={{ label: statusLabel, tone: status.tone }}
      caption={caption}
    />
  );
}

function KiloPassReferralsBody({ summary }: Readonly<{ summary: KiloPassReferralRewardSummary }>) {
  const { t } = useTranslation();
  const { totals, referrerCap, rewards } = summary;
  return (
    <KiloPassReferralsFrame>
      <DetailScreenScrollView contentContainerClassName={SCREEN_BODY_CLASS}>
        <KiloPassReferralEligibilityCard subscriptionContext={summary.subscriptionContext} />

        <Section label={t('kiloPass.referrals.summaryLabel')}>
          <KiloPassReferralCapNotice referrerCap={referrerCap} />
          <RowGroup>
            <KvRow
              label={t('kiloPass.referrals.totalRewards')}
              value={String(totals.totalRewards)}
              valueFace="numeric"
            />
            <KvRow
              label={t('kiloPass.referrals.pendingRewards')}
              value={String(totals.pendingRewards)}
              valueFace="numeric"
            />
            <KvRow
              label={t('kiloPass.referrals.appliedRewards')}
              value={String(totals.appliedRewards)}
              valueFace="numeric"
            />
            <KvRow
              label={t('kiloPass.referrals.totalBonusValue')}
              value={formatKiloPassReferralUsd(totals.totalRewardAmountUsd)}
              valueFace="numeric"
              valueDirection="ltr"
            />
            <KvRow
              label={t('kiloPass.referrals.pendingBonusValue')}
              value={formatKiloPassReferralUsd(totals.pendingRewardAmountUsd)}
              valueFace="numeric"
              valueDirection="ltr"
            />
            <KvRow
              label={t('kiloPass.referrals.appliedBonusValue')}
              value={formatKiloPassReferralUsd(totals.appliedRewardAmountUsd)}
              valueFace="numeric"
              valueDirection="ltr"
            />
            <KvRow
              label={t('kiloPass.referrals.referrerRewardsGranted')}
              value={t('kiloPass.referrals.referrerRewardsGrantedValue', {
                granted: referrerCap.grantedRewards,
                limit: referrerCap.limit,
              })}
              valueFace="numeric"
            />
          </RowGroup>
        </Section>

        <Section label={t('kiloPass.referrals.historyLabel')}>
          {rewards.length === 0 ? (
            <EmptyState
              placement="static"
              inset="none"
              align="start"
              icon={UserPlus}
              title={t('kiloPass.referrals.noRewardsTitle')}
              description={t('kiloPass.referrals.noRewardsDescription')}
            />
          ) : (
            <RowGroup>
              {rewards.map(reward => (
                <KiloPassReferralRewardRow key={reward.id} reward={reward} />
              ))}
            </RowGroup>
          )}
        </Section>
      </DetailScreenScrollView>
    </KiloPassReferralsFrame>
  );
}

export function KiloPassReferralsScreen() {
  const trpc = useTRPC();
  const summaryQuery = useQuery(trpc.kiloPass.getReferralRewardSummary.queryOptions());
  const summary = summaryQuery.data;

  if (summaryQuery.isPending) {
    return <KiloPassReferralsLoadingScreen />;
  }
  if (!summary) {
    return (
      <KiloPassReferralsErrorScreen
        onRetry={() => {
          void summaryQuery.refetch();
        }}
      />
    );
  }
  return <KiloPassReferralsBody summary={summary} />;
}
