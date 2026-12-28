import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { TriangleAlert } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanDisplayStatus,
  type CodingPlanQuotaWindow,
  codingPlanQuotaWindowKey,
  codingPlanStatusLabelKey,
  type CodingPlanSubscriptionDetail,
  type CodingPlanUsageState,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getCodingPlanQuotaDepletion,
  isCodingPlanQuotaLow,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPercent, formatPrefixedUsd } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn, parseTimestamp } from '@/lib/utils';

const STATUS_TONE = {
  active: 'good',
  pending_cancellation: 'warn',
  past_due: 'danger',
  canceled: 'muted',
} as const satisfies Record<CodingPlanDisplayStatus, 'good' | 'warn' | 'danger' | 'muted'>;

function formatPrice(detail: CodingPlanSubscriptionDetail, locale: string): string {
  return formatPrefixedUsd(detail.costKiloCredits, locale, {
    minimumFractionDigits: Number.isInteger(detail.costKiloCredits) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function attentionTone(status: CodingPlanDisplayStatus): 'error' | 'warn' | 'status' {
  if (status === 'past_due') {
    return 'error';
  }
  if (status === 'pending_cancellation') {
    return 'warn';
  }
  return 'status';
}

export function SectionError({
  message,
  onRetry,
  isRetrying,
}: Readonly<{ message: string; onRetry?: () => void; isRetrying?: boolean }>) {
  const { t } = useTranslation();
  return (
    <View className="gap-2">
      <AccessibleStatus message={message} tone="status" className="text-sm" />
      {onRetry === undefined ? null : (
        <Button
          variant="outline"
          size="sm"
          loading={isRetrying}
          onPress={onRetry}
          accessibilityLabel={t('common.retry')}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      )}
    </View>
  );
}

export function PlanSummary({ detail }: Readonly<{ detail: CodingPlanSubscriptionDetail }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(detail);
  const billingDate = getCodingPlanBillingDate(detail);
  const formattedDate = formatDate(parseTimestamp(billingDate.date), locale, {
    dateStyle: 'medium',
  });
  const amount = formatPrice(detail, locale);
  const price =
    detail.billingPeriodDays === 30
      ? t('codingPlans.priceMonthly', { amount })
      : t('codingPlans.priceForDays', { amount, days: detail.billingPeriodDays });
  const attentionKey =
    status === 'canceled' ? 'codingPlans.attentionCanceled' : codingPlanAttentionNoteKey(status);
  const tone = STATUS_TONE[status];

  return (
    <Section label={t('codingPlans.sectionSummary')}>
      <RowGroup>
        <KvRow
          label={t('common.status')}
          value={t(codingPlanStatusLabelKey(status))}
          valueFace="text"
          valueTone={tone}
        />
        <KvRow
          label={t('agentChat.contextUsage.provider')}
          value={detail.providerName}
          valueFace="text"
        />
        <KvRow label={t('codingPlans.plan')} value={detail.planName} valueFace="text" />
        <KvRow label={t('codingPlans.price')} value={price} valueFace="numeric" />
        <KvRow
          label={t('codingPlans.paymentSource')}
          value={t('profile.credits')}
          valueFace="text"
        />
        <KvRow
          label={t(codingPlanBillingDateLabelKey(billingDate.kind))}
          value={formattedDate}
          valueFace="numeric"
        />
      </RowGroup>
      {attentionKey === null ? null : (
        <AccessibleStatus
          message={t(attentionKey, { date: formattedDate })}
          tone={attentionTone(status)}
          className="text-sm"
        />
      )}
    </Section>
  );
}

function QuotaWindow({ window }: Readonly<{ window: CodingPlanQuotaWindow }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const low = isCodingPlanQuotaLow(window.remainingPercent);
  const remaining = 100 - getCodingPlanQuotaDepletion(window.remainingPercent);
  const resetsAt = formatDate(parseTimestamp(window.resetsAt), locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  return (
    <RowFrame>
      <View className="gap-1">
        <Text variant="caption">
          {t(codingPlanQuotaWindowKey(window.period.unit), {
            value: window.period.value,
          })}
        </Text>
        <View className="flex-row items-baseline gap-1">
          <Text variant="figure">{formatPercent(window.remainingPercent, locale)}</Text>
          <Text variant="caption">{t('codingPlans.remaining')}</Text>
        </View>
        <View
          className="h-2 overflow-hidden rounded-full bg-muted-soft"
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, max: 100, now: remaining }}
        >
          <View
            className={cn('h-full self-start rounded-full', low ? 'bg-destructive' : 'bg-primary')}
            style={{ width: `${remaining}%` }}
          />
        </View>
        <Text variant="caption">{t('codingPlans.quotaResetsAt', { date: resetsAt })}</Text>
      </View>
    </RowFrame>
  );
}

export function QuotaSection({
  state,
  isPermanentError,
  isRetrying,
  onRetry,
}: Readonly<{
  state: CodingPlanUsageState;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const hasLowQuota =
    state.kind === 'ready' &&
    state.usage.subscription.windows.some(window => isCodingPlanQuotaLow(window.remainingPercent));
  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <RowGroup>
        <RowSkeleton subtitle lines={2} rowFrame />
        <RowSkeleton subtitle lines={2} rowFrame />
      </RowGroup>
    );
  } else if (state.kind === 'unavailable') {
    body = (
      <SectionError
        message={t('codingPlans.quotaUnavailable')}
        onRetry={isPermanentError ? undefined : onRetry}
        isRetrying={isRetrying}
      />
    );
  } else {
    body = (
      <RowGroup>
        {state.usage.subscription.windows.map(window => (
          <QuotaWindow key={window.id} window={window} />
        ))}
      </RowGroup>
    );
  }
  return (
    <Section label={t('codingPlans.sectionQuota')}>
      <Text variant="caption">{t('codingPlans.quotaDescription')}</Text>
      {hasLowQuota ? (
        <View className="flex-row items-center gap-2 rounded-xl border border-danger-tile-border bg-danger-tile-bg px-3 py-2">
          <View className="shrink-0">
            <TriangleAlert size={16} color={colors.destructive} />
          </View>
          <AccessibleStatus
            message={t('codingPlans.quotaLow')}
            tone="error"
            className="min-w-0 flex-1 text-sm font-medium text-foreground"
          />
        </View>
      ) : null}
      {body}
    </Section>
  );
}

function DetailValueRow({ label, value }: Readonly<{ label: string; value: string }>) {
  return (
    <RowFrame>
      <View className="gap-1.5">
        <Text variant="caption">{label}</Text>
        <Text className="text-sm text-foreground">{value}</Text>
      </View>
    </RowFrame>
  );
}

export function ApiKeySection({ detail }: Readonly<{ detail: CodingPlanSubscriptionDetail }>) {
  const { t } = useTranslation();
  const setup = detail.hasInstalledByokKey
    ? t('codingPlans.installedByok')
    : t('codingPlans.noInstalledByok', { provider: detail.providerName });
  const routing = detail.hasInstalledByokKey
    ? detail.routeLabel
    : t('codingPlans.noManagedRouting');
  return (
    <Section label={t('profile.providerKeys.apiKeyLabel')}>
      <RowGroup>
        <DetailValueRow label={t('codingPlans.setup')} value={setup} />
        <DetailValueRow label={t('codingPlans.routing')} value={routing} />
      </RowGroup>
    </Section>
  );
}
