/* eslint-disable max-lines -- the read-only seat subscription screen composes its detail, utilization and scheduled-change states on one surface. */
import { useTranslation } from 'react-i18next';
import { I18nManager, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState } from '@/components/empty-state';
import { BillingCardSkeleton } from '@/components/organization/billing-card-skeleton';
import { formatSeatCount, getOrgSubscriptionState } from '@/components/organization/billing-model';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import {
  formatSeatPrice,
  getNextBillingDate,
  getScheduledBillingCycleChange,
  getScheduledSeatDecrease,
  getSeatPriceCycleLabel,
  getSeatPriceInterval,
  getSeatUtilizationPercent,
  type OrgSeatSubscriptionDetail,
} from '@/components/organization/seat-subscription-model';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Card } from '@/components/ui/card';
import { CreditCard } from '@/components/ui/icons';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { UNMEASURED_VALUE } from '@/lib/format';
import { useOrgSeatSubscription } from '@/lib/hooks/use-org-billing-queries';
import { isMoneyRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const PROGRESS_BAR_HEIGHT = 8;

type SeatUtilizationProgressProps = Readonly<{
  percent: number;
  accessibilityLabel: string;
}>;

function SeatUtilizationProgress({ percent, accessibilityLabel }: SeatUtilizationProgressProps) {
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

type SeatSubscriptionContentProps = Readonly<{
  planName: string;
  data: OrgSeatSubscriptionDetail | null | undefined;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
}>;

/**
 * The read-only seat subscription readout: plan, state, billing cycle, seat
 * price, next billing date, seat utilization and scheduled changes. Never
 * offers purchase, checkout, seat editing, cancellation or external billing.
 */
export function SeatSubscriptionContent({
  planName,
  data,
  isPending,
  isError,
  isFetching,
  onRetry,
}: SeatSubscriptionContentProps) {
  const { t } = useTranslation();

  if (isPending) {
    return (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section label={t('organization.billing.subscription')}>
          <BillingCardSkeleton rows={5} />
        </Section>
        <Section label={t('organization.billing.seats')}>
          <Card>
            <Skeleton className="h-4 w-1/2 bg-muted-soft" />
            <Skeleton className="h-2 w-full rounded-full bg-muted-soft" />
          </Card>
        </Section>
      </DetailScreenScrollView>
    );
  }

  if (isError) {
    return (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <QueryError placement="top" onRetry={onRetry} isRetrying={isFetching} />
      </DetailScreenScrollView>
    );
  }

  const subscription = data?.subscription ?? null;
  if (data == null || subscription == null) {
    return (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <EmptyState
          icon={CreditCard}
          title={t('organization.billing.stateNone')}
          description={t('organization.billing.seatSubscription.emptyDescription')}
          placement="top"
        />
      </DetailScreenScrollView>
    );
  }

  const paidSeatItemId = data.paidSeatItemId;
  const paidSeatItem = paidSeatItemId
    ? (subscription.items.data.find(entry => entry.id === paidSeatItemId) ?? null)
    : null;
  const interval = getSeatPriceInterval(paidSeatItem);
  const state = getOrgSubscriptionState(data);
  const seatUtilization = getSeatUtilizationPercent(data.seatsUsed, data.totalSeats);
  const nextBilling = getNextBillingDate(data) ?? UNMEASURED_VALUE;
  const scheduledSeatChange = getScheduledSeatDecrease(data);
  const scheduledCycleChange = getScheduledBillingCycleChange(data);
  const hasScheduledChanges = scheduledSeatChange != null || scheduledCycleChange != null;

  return (
    <DetailScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
    >
      <Section label={t('organization.billing.subscription')}>
        <RowGroup>
          <KvRow label={t('organization.hub.plan')} value={planName} valueFace="text" />
          <KvRow
            label={t('organization.billing.state')}
            value={state.label}
            valueFace="text"
            valueTone={state.tone}
          />
          <KvRow
            label={t('organization.billing.seatSubscription.billingCycle')}
            value={getSeatPriceCycleLabel(interval)}
            valueFace="text"
          />
          <KvRow
            label={t('organization.billing.seatSubscription.price')}
            value={formatSeatPrice(subscription.items.data, paidSeatItemId)}
            valueFace="numeric"
            valueDirection="ltr"
          />
          <KvRow
            label={t('organization.billing.seatSubscription.nextBilling')}
            value={nextBilling}
            valueFace="text"
          />
        </RowGroup>
      </Section>

      <Section label={t('organization.billing.seats')}>
        <Card>
          <View className="flex-row items-center justify-between gap-3">
            <Text variant="muted" className="text-sm">
              {t('organization.billing.seatSubscription.seatUtilization')}
            </Text>
            <Text className="text-sm font-medium tabular-nums">
              {isolateLtrBidiText(formatSeatCount(data.seatsUsed, data.totalSeats))}
            </Text>
          </View>
          <SeatUtilizationProgress
            percent={seatUtilization}
            accessibilityLabel={t('organization.billing.seatSubscription.seatUtilization')}
          />
        </Card>
      </Section>

      {hasScheduledChanges ? (
        <Section label={t('kiloPass.manage.scheduledChange')}>
          <RowGroup>
            {scheduledSeatChange == null ? null : (
              <View className="gap-1 px-4 py-3">
                <Text className="text-sm font-medium">
                  {t('organization.billing.seatSubscription.seatDecreaseScheduled')}
                </Text>
                <Text variant="muted" className="text-sm">
                  {scheduledSeatChange}
                </Text>
              </View>
            )}
            {scheduledCycleChange == null ? null : (
              <View className="gap-1 px-4 py-3">
                <Text className="text-sm font-medium">
                  {t('organization.billing.seatSubscription.scheduledBillingCycleChange')}
                </Text>
                <Text variant="muted" className="text-sm">
                  {scheduledCycleChange}
                </Text>
              </View>
            )}
          </RowGroup>
        </Section>
      ) : null}
    </DetailScreenScrollView>
  );
}

type OrganizationSeatSubscriptionScreenProps = Readonly<{
  /** Explicit org id from the route's `?org=`, replacing the persisted selection for this render. */
  organizationIdOverride?: string;
}>;

/**
 * The organization's read-only seat subscription details: plan, billing cycle,
 * seat price, next billing date, seat utilization and scheduled changes.
 */
export function OrganizationSeatSubscriptionScreen({
  organizationIdOverride,
}: OrganizationSeatSubscriptionScreenProps = {}) {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary(organizationIdOverride);
  const hasBillingRole = isMoneyRole(role);
  const subscription = useOrgSeatSubscription(organizationId, hasBillingRole);

  const screenTitle = t('organization.billing.seatSubscription.title');

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={screenTitle}
        backFallback={ORGANIZATION_HUB_PATH}
        organizationIdOverride={organizationIdOverride}
      />
    );
  }

  if (!hasBillingRole) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={screenTitle} backFallback={ORGANIZATION_HUB_PATH} />
        <PermissionDenied
          description={t('organization.billing.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  const planName =
    org.plan === 'enterprise'
      ? t('organization.hub.planEnterprise')
      : t('organization.hub.planTeams');

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={screenTitle} backFallback={ORGANIZATION_HUB_PATH} />
      <SeatSubscriptionContent
        planName={planName}
        data={subscription.data}
        isPending={subscription.isPending}
        isError={subscription.isError}
        isFetching={subscription.isFetching}
        onRetry={() => {
          void subscription.refetch();
        }}
      />
    </View>
  );
}
