import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanDetail,
  type CodingPlanDisplayStatus,
  codingPlanStatusLabelKey,
  formatCodingPlanPrice,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { cn, parseTimestamp } from '@/lib/utils';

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

function attentionTone(status: CodingPlanDisplayStatus): 'error' | 'status' | 'warn' {
  if (status === 'past_due') {
    return 'error';
  }
  if (status === 'canceled') {
    return 'status';
  }
  return 'warn';
}

export function CodingPlanDetailSummary({
  subscription,
}: Readonly<{ subscription: CodingPlanDetail }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(subscription);
  const billingDate = getCodingPlanBillingDate(subscription);
  const formattedBillingDate = formatDate(parseTimestamp(billingDate.date), locale, {
    dateStyle: 'medium',
  });
  const amount = formatPrefixedUsd(subscription.costKiloCredits, locale, {
    minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const price = formatCodingPlanPrice(amount, locale, {
    days: subscription.billingPeriodDays,
    t,
  });
  const attentionKey = codingPlanAttentionNoteKey(status);
  const canceledNote =
    status === 'canceled'
      ? t('codingPlans.attentionCanceled', { date: formattedBillingDate })
      : null;
  const attentionNote =
    attentionKey === null ? canceledNote : t(attentionKey, { date: formattedBillingDate });

  return (
    <>
      <View className="gap-1">
        <Text variant="large">{`${subscription.providerName} ${subscription.planName}`}</Text>
        <View className="flex-row flex-wrap items-center gap-2">
          <View
            className={cn('shrink-0 rounded-full border px-2 py-0.5', STATUS_BADGE_CLASS[status])}
          >
            <Text variant="caption" className={STATUS_BADGE_TEXT_CLASS[status]}>
              {t(codingPlanStatusLabelKey(status))}
            </Text>
          </View>
          <Text variant="caption">{subscription.routeLabel}</Text>
        </View>
        {attentionNote === null ? null : (
          <AccessibleStatus
            message={attentionNote}
            tone={attentionTone(status)}
            className="text-xs"
          />
        )}
      </View>
      <Section label={t('codingPlans.summarySection')}>
        <RowGroup>
          <KvRow
            label={t('agentChat.contextUsage.provider')}
            value={subscription.providerName}
            valueFace="text"
          />
          <KvRow
            label={t('organization.hub.plan')}
            value={subscription.planName}
            valueFace="text"
          />
          <KvRow label={t('codingPlans.priceLabel')} value={price} valueFace="numeric" />
          <KvRow
            label={t('codingPlans.paymentSourceLabel')}
            value={t('profile.credits')}
            valueFace="text"
          />
          <KvRow
            label={t(codingPlanBillingDateLabelKey(billingDate.kind))}
            value={formattedBillingDate}
            valueFace="numeric"
          />
        </RowGroup>
      </Section>
    </>
  );
}
