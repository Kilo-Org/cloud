import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import {
  computePolicyLabel,
  formatReviewComputeHourlyRate,
  type ReviewComputeNoticeKind,
  reviewComputeNoticeKind,
  type ReviewComputeRateData,
  reviewComputeRatePlan,
  reviewComputeReasonKey,
} from '@/lib/code-reviewer-compute';
import { useCodeReviewRate, useReviewComputeOffers } from '@/lib/hooks/use-code-reviewer-compute';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';

export type ComputeNoticeCardProps = {
  kind: ReviewComputeNoticeKind;
  rate: ReviewComputeRateData | undefined;
  isError: boolean;
  isRetrying?: boolean;
  onRetry: () => void;
};

function policyLabel(status: ReviewComputeRateData, t: TFunction): string | undefined {
  if (computePolicyLabel(status) === undefined) {
    return undefined;
  }
  if (status.policy === 'exempt') {
    return t('codeReviewer.compute.policyIncluded');
  }
  if (status.policy === 'shadow') {
    return status.admitted
      ? t('codeReviewer.compute.policyRollout')
      : t('agentChat.modelSelector.unavailable');
  }
  return undefined;
}

function reasonText(reason: string, t: TFunction): string {
  const key = reviewComputeReasonKey(reason);
  return key === undefined ? reason : t(key);
}

/**
 * Presentation-only card shared by the live notice and the design-gate
 * fixture. It never offers a billing, purchase, or checkout link.
 */
export function ComputeNoticeCard({
  kind,
  rate,
  isError,
  isRetrying = false,
  onRetry,
}: Readonly<ComputeNoticeCardProps>) {
  const { t, i18n } = useTranslation();
  const label = rate === undefined ? undefined : policyLabel(rate, t);
  const fallback =
    kind.kind === 'fallback' || (kind.kind === 'byoc' && rate?.placement === 'dedicated');
  const formatRate = (hourlyUsd: number | null | undefined): string => {
    if (hourlyUsd == null) {
      return t('credits.priceUnavailable');
    }
    return formatReviewComputeHourlyRate(hourlyUsd, i18n.language);
  };

  if (fallback && !isError) {
    return (
      <Card>
        <Text className="text-sm font-medium">
          {t('codeReviewer.compute.noticeUnavailableTitle')}
        </Text>
        <View className="gap-1">
          <Text variant="muted" className="text-xs">
            {kind.kind === 'fallback' && kind.reason !== undefined
              ? reasonText(kind.reason, t)
              : t('codeReviewer.compute.noticeUnavailableDefault')}
          </Text>
          <Text variant="muted" className="text-xs">
            {t('codeReviewer.compute.noticeFallbackDefault')}
          </Text>
          {rate === undefined ? null : (
            <Text className="text-xs font-medium">{label ?? formatRate(rate.hourlyUsd)}</Text>
          )}
        </View>
      </Card>
    );
  }

  if (kind.kind === 'byoc' && !isError && rate?.placement === 'byoc') {
    return (
      <Card>
        <Text className="text-sm font-medium">{t('codeReviewer.compute.noticeByocTitle')}</Text>
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.compute.noticeByocBody', { label: kind.label })}
        </Text>
      </Card>
    );
  }

  if (isError) {
    return (
      <Card>
        <Text className="text-sm font-medium">
          {t('codeReviewer.compute.noticePricingUnavailableTitle')}
        </Text>
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.compute.noticePricingUnavailableBody')}
        </Text>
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
      </Card>
    );
  }

  if (label !== undefined) {
    return (
      <Card>
        <Text className="text-sm font-medium">{t('codeReviewer.compute.noticePolicyTitle')}</Text>
        <Text variant="muted" className="text-xs">
          {label}
        </Text>
      </Card>
    );
  }

  if (!rate?.enabled) {
    return null;
  }

  return (
    <Card>
      <Text className="text-sm font-medium">{t('codeReviewer.compute.noticePaidTitle')}</Text>
      <View className="gap-1">
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.compute.noticePaidBody')}
        </Text>
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.compute.noticePaidUsage', { rate: formatRate(rate.hourlyUsd) })}
        </Text>
      </View>
    </Card>
  );
}

/**
 * Informational compute notice across GitHub, GitLab, and Bitbucket overviews.
 * A selected allocation is described only after its offer resolves, so the
 * notice never contradicts the Compute picker while offers load or fail.
 */
export function CodeReviewComputeNotice({
  organizationId,
  repositoryType,
  allocation = null,
}: Readonly<{
  organizationId?: string;
  repositoryType: ReviewerPlatform;
  allocation?: SandboxAllocation | null;
}>) {
  const offers = useReviewComputeOffers({
    organizationId,
    repositoryType,
    enabled: organizationId !== undefined && allocation !== null,
  });
  const kind = reviewComputeNoticeKind(allocation, offers.data);
  const ratePlan = reviewComputeRatePlan({ organizationId, allocation, kind });
  const defaultRate = useCodeReviewRate({
    organizationId,
    enabled: ratePlan.defaultEnabled,
  });
  const allocationRate = useCodeReviewRate({
    organizationId,
    allocation: ratePlan.allocation,
    enabled: ratePlan.allocationEnabled,
  });
  const activeRate = ratePlan.active === 'allocation' ? allocationRate : defaultRate;

  if (
    (allocation !== null && organizationId === undefined) ||
    kind === undefined ||
    (allocation !== null && (offers.isPending || offers.isError))
  ) {
    return null;
  }

  return (
    <ComputeNoticeCard
      kind={kind}
      rate={activeRate.data}
      isError={activeRate.isError}
      isRetrying={activeRate.isFetching}
      onRetry={() => {
        void activeRate.refetch();
      }}
    />
  );
}
