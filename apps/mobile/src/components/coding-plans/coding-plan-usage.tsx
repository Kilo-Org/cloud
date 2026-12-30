import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  codingPlanQuotaPeriodLabelKey,
  type CodingPlanQuotaWindow,
  type CodingPlanUsageState,
  deriveCodingPlanUsageState,
  formatCodingPlanQuotaReset,
  formatCodingPlanRemainingPercent,
  getCodingPlanQuotaDepletion,
  isCodingPlanQuotaLow,
} from '@/lib/billing/coding-plans';
import { useTRPC } from '@/lib/trpc';
import { isRetryableTrpcError } from '@/lib/trpc-error';
import { cn } from '@/lib/utils';

type CodingPlanUsageVariant = 'compact' | 'full';

type CodingPlanUsageViewProps = Readonly<{
  state: CodingPlanUsageState;
  variant: CodingPlanUsageVariant;
  onRetry?: () => void;
  isRetrying?: boolean;
}>;

function QuotaProgressBar({ remainingPercent }: Readonly<{ remainingPercent: number }>) {
  const depletion = getCodingPlanQuotaDepletion(remainingPercent);
  const low = isCodingPlanQuotaLow(remainingPercent);
  const width = useSharedValue(depletion);
  useEffect(() => {
    width.value = depletion;
  }, [depletion, width]);
  const fillStyle = useAnimatedStyle(() => ({ width: `${width.value}%` }));
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now: depletion }}
      className="h-2 overflow-hidden rounded-full bg-ring-track"
    >
      <Animated.View
        className={cn('h-full rounded-full', low ? 'bg-destructive' : 'bg-primary')}
        style={fillStyle}
      />
    </View>
  );
}

function QuotaWindowView({
  quotaWindow,
  variant,
}: Readonly<{ quotaWindow: CodingPlanQuotaWindow; variant: CodingPlanUsageVariant }>) {
  const { t, i18n } = useTranslation();
  const percent = formatCodingPlanRemainingPercent(quotaWindow.remainingPercent, i18n.language);
  const depletion = getCodingPlanQuotaDepletion(quotaWindow.remainingPercent);
  const usedPercent = formatCodingPlanRemainingPercent(depletion, i18n.language);
  const low = isCodingPlanQuotaLow(quotaWindow.remainingPercent);
  const period = t(codingPlanQuotaPeriodLabelKey(quotaWindow.period), {
    value: quotaWindow.period.value,
  });
  const reset = formatCodingPlanQuotaReset(quotaWindow.resetsAt, i18n.language);
  return (
    <View className="gap-1.5">
      <Text variant="caption">{period}</Text>
      <View className="flex-row flex-wrap items-baseline justify-between gap-2">
        <View className="flex-row items-baseline gap-2">
          <Text
            variant={variant === 'full' ? 'figure' : 'stat'}
            className={cn(low && 'text-destructive')}
          >
            {percent}
          </Text>
          <Text variant="muted">{t('common.remaining')}</Text>
        </View>
        <Text variant="caption" className={cn(low && 'text-destructive')}>
          {`${usedPercent} ${t('agentChat.contextUsage.used')}`}
        </Text>
      </View>
      <QuotaProgressBar remainingPercent={quotaWindow.remainingPercent} />
      <Text variant="caption">{t('codingPlans.quotaResetsAt', { date: reset })}</Text>
    </View>
  );
}

function QuotaSkeleton({ variant }: Readonly<{ variant: CodingPlanUsageVariant }>) {
  if (variant === 'compact') {
    return (
      <View className="gap-1.5">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-2 w-full" />
        <Skeleton className="h-3 w-32" />
      </View>
    );
  }
  return (
    <Card>
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-2 w-full" />
      <Skeleton className="h-3 w-32" />
    </Card>
  );
}

export function CodingPlanUsageView({
  state,
  variant,
  onRetry,
  isRetrying = false,
}: CodingPlanUsageViewProps) {
  const { t } = useTranslation();

  if (variant === 'compact') {
    if (state.kind === 'loading') {
      return <QuotaSkeleton variant="compact" />;
    }
    if (state.kind === 'error') {
      return (
        <Text variant="caption" className="mt-1">
          {t('codingPlans.quotaUnavailableCompact')}
        </Text>
      );
    }
    if (state.kind === 'empty') {
      return (
        <Text variant="caption" className="mt-1">
          {t('codingPlans.quotaEmpty')}
        </Text>
      );
    }
    return (
      <View className="mt-1 gap-2">
        <Text variant="caption">{t('codingPlans.quotaTitle')}</Text>
        {state.usage.subscription.windows.map(quotaWindow => (
          <QuotaWindowView key={quotaWindow.id} quotaWindow={quotaWindow} variant="compact" />
        ))}
      </View>
    );
  }

  let content: ReactNode = null;
  if (state.kind === 'loading') {
    content = (
      <View accessibilityRole="progressbar" accessibilityLabel={t('common.loading')}>
        <QuotaSkeleton variant="full" />
      </View>
    );
  } else if (state.kind === 'error') {
    content = (
      <Card>
        <AccessibleStatus message={t('codingPlans.quotaUnavailable')} tone="error" />
        {onRetry ? (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            loading={isRetrying}
            accessibilityLabel={t('common.retry')}
            onPress={onRetry}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        ) : null}
      </Card>
    );
  } else if (state.kind === 'empty') {
    content = (
      <Card>
        <Text variant="muted">{t('codingPlans.quotaEmpty')}</Text>
      </Card>
    );
  } else {
    content = (
      <Card>
        <Text variant="muted">{t('codingPlans.quotaDescription')}</Text>
        {state.usage.subscription.windows.map((quotaWindow, index) => (
          <View
            key={quotaWindow.id}
            className={cn(index > 0 && 'border-t-[0.5px] border-hair-soft pt-3')}
          >
            <QuotaWindowView quotaWindow={quotaWindow} variant="full" />
          </View>
        ))}
      </Card>
    );
  }
  return <Section label={t('codingPlans.quotaTitle')}>{content}</Section>;
}

/** Provider-reported quota for one managed Coding Plan subscription. */
export function CodingPlanUsage({
  subscriptionId,
  variant,
}: Readonly<{ subscriptionId: string; variant: CodingPlanUsageVariant }>) {
  const trpc = useTRPC();
  const query = useQuery(trpc.codingPlans.getUsage.queryOptions({ subscriptionId }));
  const state = deriveCodingPlanUsageState({
    isPending: query.isPending,
    isError: query.isError,
    data: query.data,
  });
  return (
    <CodingPlanUsageView
      state={state}
      variant={variant}
      isRetrying={query.isFetching}
      onRetry={
        isRetryableTrpcError(query.error)
          ? () => {
              void query.refetch();
            }
          : undefined
      }
    />
  );
}
