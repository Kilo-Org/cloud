import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Card } from '@/components/ui/card';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanBillingHistoryState,
  type CodingPlanDisplayStatus,
  codingPlanQuotaPeriodWindowKey,
  type CodingPlanQuotaWindow,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  type CodingPlanUsageState,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  isCodingPlanQuotaLow,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPercent, formatPrefixedUsd } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn, parseTimestamp } from '@/lib/utils';

import { CodingPlanBillingHistorySection, InlineSectionError } from './coding-plan-detail-billing';

const STATUS_BADGE_CLASS = {
  active: 'border-good-tile-border bg-good-tile-bg',
  pending_cancellation: 'border-warn-tile-border bg-warn-tile-bg',
  past_due: 'border-danger-tile-border bg-danger-tile-bg',
  canceled: 'border-border bg-hair-soft',
} satisfies Record<CodingPlanDisplayStatus, string>;

const STATUS_BADGE_TEXT_CLASS = {
  active: 'text-good',
  pending_cancellation: 'text-warn',
  past_due: 'text-destructive',
  canceled: 'text-muted-foreground',
} satisfies Record<CodingPlanDisplayStatus, string>;

function CodingPlanQuotaWindowCard({ window }: Readonly<{ window: CodingPlanQuotaWindow }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const low = isCodingPlanQuotaLow(window.remainingPercent);
  const percent = formatPercent(window.remainingPercent, locale);
  const period = t(codingPlanQuotaPeriodWindowKey(window.period.unit), {
    value: window.period.value,
  });
  const resets = t('codingPlans.detail.quotaResetsAt', {
    date: formatDate(parseTimestamp(window.resetsAt), locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
  });
  return (
    <Card>
      <View className="flex-row items-center justify-between gap-3">
        <Text variant="muted" className="min-w-0 flex-1">
          {period}
        </Text>
        {low ? (
          <View className="shrink-0 rounded-full border border-danger-tile-border bg-danger-tile-bg px-2 py-0.5">
            <Text variant="caption" className="text-destructive">
              {t('codingPlans.detail.lowQuotaLabel')}
            </Text>
          </View>
        ) : null}
      </View>
      <View className="flex-row items-baseline gap-2">
        <Text variant="figure" className={low ? 'text-destructive' : undefined}>
          {percent}
        </Text>
        <Text variant="muted">{t('common.remaining')}</Text>
      </View>
      <Text variant="caption">{resets}</Text>
      {low ? (
        <AccessibleStatus
          message={t('codingPlans.detail.lowQuota', { percent })}
          tone="error"
          className="text-xs"
        />
      ) : null}
    </Card>
  );
}

export function CodingPlanDetailContent({
  subscription,
  usage,
  isRetryingUsage,
  onRetryUsage,
  billing,
  isRetryingBilling,
  onRetryBilling,
  onLoadMoreBilling,
}: Readonly<{
  subscription: CodingPlanSubscription;
  usage: CodingPlanUsageState;
  isRetryingUsage: boolean;
  onRetryUsage: () => void;
  billing: CodingPlanBillingHistoryState;
  isRetryingBilling: boolean;
  onRetryBilling: () => void;
  onLoadMoreBilling: () => void;
}>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(subscription);
  const billingDate = getCodingPlanBillingDate(subscription);
  const formattedDate = formatDate(parseTimestamp(billingDate.date), locale, {
    dateStyle: 'medium',
  });
  const amount = formatPrefixedUsd(subscription.costKiloCredits, locale, {
    minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const price =
    subscription.billingPeriodDays === 30
      ? t('codingPlans.priceMonthly', { amount })
      : t('codingPlans.priceForDays', { amount, days: subscription.billingPeriodDays });
  const billingLabel = t(codingPlanBillingDateLabelKey(billingDate.kind));
  const attentionKey = codingPlanAttentionNoteKey(status);
  const attentionNote = attentionKey === null ? null : t(attentionKey, { date: formattedDate });
  const title = `${subscription.providerName} ${subscription.planName}`;
  let usageBody: ReactNode = null;
  if (usage.kind === 'loading') {
    usageBody = (
      <View className="gap-3">
        {[0, 1].map(index => (
          <Card key={index}>
            <Skeleton className="h-4 w-24 rounded" />
            <Skeleton className="h-7 w-20 rounded" />
            <Skeleton className="h-3 w-36 rounded" />
          </Card>
        ))}
      </View>
    );
  } else if (usage.kind === 'error') {
    usageBody = (
      <InlineSectionError
        message={t('codingPlans.detail.quotaUnavailable')}
        onRetry={usage.retryable ? onRetryUsage : undefined}
        isRetrying={isRetryingUsage}
      />
    );
  } else {
    usageBody = (
      <View className="gap-3">
        {usage.windows.map(window => (
          <CodingPlanQuotaWindowCard key={window.id} window={window} />
        ))}
      </View>
    );
  }
  return (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      <View className="gap-2">
        <View className="flex-row flex-wrap items-center gap-2">
          <Text variant="heading" className="min-w-0 shrink">
            {title}
          </Text>
          <View
            className={cn('shrink-0 rounded-full border px-2 py-0.5', STATUS_BADGE_CLASS[status])}
          >
            <Text variant="caption" className={STATUS_BADGE_TEXT_CLASS[status]}>
              {t(codingPlanStatusLabelKey(status))}
            </Text>
          </View>
        </View>
        {attentionNote === null ? null : (
          <AccessibleStatus
            message={attentionNote}
            tone={status === 'past_due' ? 'error' : 'warn'}
            className="text-sm"
          />
        )}
      </View>
      <RowGroup>
        <KvRow
          label={t('agentChat.contextUsage.provider')}
          value={subscription.providerName}
          valueFace="text"
        />
        <KvRow label={t('organization.hub.plan')} value={subscription.planName} valueFace="text" />
        <KvRow label={t('codingPlans.detail.price')} value={price} valueFace="numeric" />
        <KvRow
          label={t('codingPlans.detail.paymentSource')}
          value={t('profile.credits')}
          valueFace="text"
        />
        <KvRow label={billingLabel} value={formattedDate} valueFace="text" />
      </RowGroup>
      <Section label={t('codingPlans.detail.apiKeyConfiguration')}>
        <RowGroup>
          <KvRow
            label={t('codingPlans.detail.setup')}
            value={
              subscription.hasInstalledByokKey
                ? t('codingPlans.detail.byokConfigured')
                : t('codingPlans.detail.noManagedKeyInstalled')
            }
            valueFace="text"
          />
          <KvRow
            label={t('codingPlans.detail.routing')}
            value={
              subscription.hasInstalledByokKey
                ? subscription.routeLabel
                : t('codingPlans.detail.noManagedRouting')
            }
            valueFace="text"
          />
        </RowGroup>
      </Section>
      {subscription.canQueryUsage ? (
        <Section label={t('codingPlans.detail.currentQuota')}>
          <Text variant="muted">{t('codingPlans.detail.quotaDescription')}</Text>
          {usageBody}
        </Section>
      ) : null}
      <Section label={t('kiloPass.manage.billingHistory')}>
        <CodingPlanBillingHistorySection
          billing={billing}
          isRetrying={isRetryingBilling}
          onRetry={onRetryBilling}
          onLoadMore={onLoadMoreBilling}
        />
      </Section>
    </TabScreenScrollView>
  );
}
