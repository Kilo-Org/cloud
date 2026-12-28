import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { type QueryErrorVariant } from '@/components/query-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { KeyRound } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import {
  type CodingPlanApiKeyRouting,
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanDisplayStatus,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
} from '@/lib/billing/coding-plans';
import { formatDate, formatPrefixedUsd } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { parseTimestamp } from '@/lib/utils';

export type CodingPlanQueryControl = Readonly<{
  errorVariant: QueryErrorVariant;
  isPermanentError: boolean;
  isRetrying: boolean;
  onRetry: () => void;
}>;

export type CodingPlanRetryControl = Pick<
  CodingPlanQueryControl,
  'isPermanentError' | 'isRetrying' | 'onRetry'
>;

export type CodingPlanBillingControl = CodingPlanQueryControl &
  Readonly<{
    isLoadingMore: boolean;
    isNextPageError: boolean;
    isNextPageRetryable: boolean;
    onLoadMore: () => void;
    onRetryNextPage: () => void;
  }>;

const SKELETON_ROW_COUNT = 2;

function statusToneFor(status: CodingPlanDisplayStatus): 'danger' | 'warn' | 'good' | 'muted' {
  if (status === 'past_due') {
    return 'danger';
  }
  if (status === 'pending_cancellation') {
    return 'warn';
  }
  if (status === 'active') {
    return 'good';
  }
  return 'muted';
}

export function StaleNotice({
  message,
  control,
}: Readonly<{ message: string; control: CodingPlanRetryControl }>) {
  const { t } = useTranslation();
  return (
    <View className="flex-row items-center justify-between gap-3">
      <AccessibleStatus message={message} tone="status" className="min-w-0 flex-1" />
      {control.isPermanentError ? null : (
        <Button
          size="sm"
          variant="outline"
          className={STATE_ACTION_CLASS}
          onPress={() => {
            control.onRetry();
          }}
          loading={control.isRetrying}
          accessibilityLabel={t('common.retry')}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      )}
    </View>
  );
}

export function CodingPlanDetailSkeleton() {
  const { t } = useTranslation();
  const labels = [
    t('codingPlans.sectionSummary'),
    t('codingPlans.sectionQuota'),
    t('codingPlans.sectionApiKey'),
    t('codingPlans.sectionBillingHistory'),
  ];
  return (
    <DetailScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      {labels.map(label => (
        <Section key={label} label={label}>
          <RowGroup leadingTile>
            {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
              <RowSkeleton key={index} tile subtitle lines={2} rowFrame />
            ))}
          </RowGroup>
        </Section>
      ))}
    </DetailScreenScrollView>
  );
}

export function CodingPlanSummarySection({
  subscription,
}: Readonly<{ subscription: CodingPlanSubscription }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const status = getCodingPlanDisplayStatus(subscription);
  const billingDate = getCodingPlanBillingDate(subscription);
  const date = formatDate(parseTimestamp(billingDate.date), locale, { dateStyle: 'medium' });
  const amount = formatPrefixedUsd(subscription.costKiloCredits, locale, {
    minimumFractionDigits: Number.isInteger(subscription.costKiloCredits) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const price =
    subscription.billingPeriodDays === 30
      ? t('codingPlans.priceMonthly', { amount })
      : t('codingPlans.priceForDays', { amount, days: subscription.billingPeriodDays });
  const attentionKey = codingPlanAttentionNoteKey(status);
  const statusTone = statusToneFor(status);
  return (
    <Section label={t('codingPlans.sectionSummary')}>
      <RowGroup>
        <KvRow
          label={t('common.status')}
          value={t(codingPlanStatusLabelKey(status))}
          valueFace="text"
          valueTone={statusTone}
        />
        <KvRow label={t('codingPlans.priceLabel')} value={price} valueFace="text" />
        <KvRow
          label={t(codingPlanBillingDateLabelKey(billingDate.kind))}
          value={date}
          valueFace="text"
        />
        <KvRow
          label={t('codingPlans.paymentSourceLabel')}
          value={t('codingPlans.paymentSourceCredits')}
          valueFace="text"
        />
      </RowGroup>
      {attentionKey === null ? null : (
        <AccessibleStatus
          message={t(attentionKey, { date })}
          tone={status === 'past_due' ? 'error' : 'warn'}
          className="text-xs"
        />
      )}
      {status === 'canceled' ? (
        <AccessibleStatus
          message={t('codingPlans.attentionCanceled')}
          tone="status"
          className="text-xs"
        />
      ) : null}
    </Section>
  );
}

export function CodingPlanApiKeyRoutingSection({
  routing,
}: Readonly<{ routing: CodingPlanApiKeyRouting }>) {
  const { t } = useTranslation();
  return (
    <Section label={t('codingPlans.sectionApiKey')}>
      <RowGroup>
        <KvRow
          icon={KeyRound}
          label={t('codingPlans.apiKeySetupLabel')}
          value={t(routing.setupKey)}
          valueFace="text"
        />
        <KvRow
          icon={KeyRound}
          label={t('codingPlans.routingLabel')}
          value={routing.kind === 'managed' ? routing.routeLabel : t(routing.routingKey)}
          valueFace="text"
        />
      </RowGroup>
    </Section>
  );
}
