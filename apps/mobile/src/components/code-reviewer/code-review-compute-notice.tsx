import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Server } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatPrefixedMoney } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useTRPC } from '@/lib/trpc';

import {
  type CodeReviewComputeNoticeState,
  resolveCodeReviewComputeNoticeState,
  reviewComputeNoticeKind,
  reviewComputeRatePlan,
} from './code-review-compute-notice-helpers';

type NoticePolicy = Extract<CodeReviewComputeNoticeState, { kind: 'policy' }>['policy'];

export function CodeReviewComputeNoticeCard({
  state,
  onRetry,
}: Readonly<{ state: CodeReviewComputeNoticeState; onRetry: () => void }>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();

  // The rate and its unit read as one left-to-right phrase. Isolating only the
  // amount leaves the slash neutral between the isolate and a right-to-left
  // unit, so the unit's direction pulls the slash to the wrong side. An LTR
  // mark after the slash keeps it beside the amount while the unit keeps its
  // own direction inside the isolated phrase.
  const formatHourlyRate = (hourlyUsd: number): string => {
    const phrase = t('cloudAgent.compute.perHour', {
      rate: formatPrefixedMoney(hourlyUsd, i18n.language),
    });
    return isolateLtrBidiText(phrase.replaceAll('/', '/\u200E'));
  };

  const formatPriceOrUnavailable = (hourlyUsd: number | null): string =>
    hourlyUsd === null
      ? t('codeReviewer.computeNotice.priceUnavailable')
      : formatHourlyRate(hourlyUsd);

  const policyText = (policy: NoticePolicy): string => {
    if (policy === 'included') {
      return t('codeReviewer.computeNotice.policyIncluded');
    }
    if (policy === 'rollout') {
      return t('codeReviewer.computeNotice.policyRollout');
    }
    return t('codeReviewer.computeNotice.policyUnavailable');
  };

  const fallbackReasonText = (
    fallbackState: Extract<CodeReviewComputeNoticeState, { kind: 'fallback' }>
  ): string => {
    const reason = fallbackState.reason;
    if (reason === undefined) {
      return t('codeReviewer.computeNotice.fallbackDefaultReason');
    }
    if (reason.kind === 'offer') {
      return reason.message;
    }
    if (reason.kind === 'selection-disabled') {
      return t('codeReviewer.computeNotice.fallbackSelectionDisabled');
    }
    if (reason.kind === 'kilo-hosted') {
      return t('codeReviewer.computeNotice.fallbackKiloHosted');
    }
    return t('codeReviewer.computeNotice.fallbackUnsupportedProvider');
  };

  const fallbackRateText = (
    rate: NonNullable<Extract<CodeReviewComputeNoticeState, { kind: 'fallback' }>['rate']>
  ): string => {
    if (rate.policy !== undefined) {
      return policyText(rate.policy);
    }
    return formatPriceOrUnavailable(rate.hourlyUsd);
  };

  return (
    <Card>
      <View className="flex-row items-start gap-3">
        <View className="pt-0.5">
          <Server size={18} color={colors.foreground} />
        </View>
        <View className="min-w-0 flex-1 gap-1.5">
          {state.kind === 'fallback' && (
            <>
              <Text className="text-sm font-semibold text-foreground">
                {t('codeReviewer.computeNotice.fallbackTitle')}
              </Text>
              <Text className="text-sm text-foreground">{fallbackReasonText(state)}</Text>
              <Text className="text-sm text-foreground">
                {t('codeReviewer.computeNotice.fallbackRunsOnDefault')}
              </Text>
              {state.rate !== undefined && (
                <Text className="text-sm text-foreground">{fallbackRateText(state.rate)}</Text>
              )}
            </>
          )}

          {state.kind === 'byoc' && (
            <>
              <Text className="text-sm font-semibold text-foreground">
                {t('codeReviewer.computeNotice.byocTitle')}
              </Text>
              <Text className="text-sm text-foreground">
                {t('codeReviewer.computeNotice.byocDescription', {
                  compute: isolateLtrBidiText(state.label),
                })}
              </Text>
            </>
          )}

          {state.kind === 'error' && (
            <>
              <Text className="text-sm font-semibold text-foreground">
                {t('codeReviewer.computeNotice.errorTitle')}
              </Text>
              <Text className="text-sm text-foreground">
                {t('codeReviewer.computeNotice.errorDescription')}
              </Text>
              <Button variant="outline" size="sm" className="self-start" onPress={onRetry}>
                <Text>{t('common.retry')}</Text>
              </Button>
            </>
          )}

          {state.kind === 'policy' && (
            <>
              <Text className="text-sm font-semibold text-foreground">
                {t('codeReviewer.computeNotice.policyTitle')}
              </Text>
              <Text className="text-sm text-foreground">{policyText(state.policy)}</Text>
            </>
          )}

          {state.kind === 'paid' && (
            <>
              <Text className="text-sm font-semibold text-foreground">
                {t('codeReviewer.computeNotice.paidTitle')}
              </Text>
              <Text className="text-sm text-foreground">
                {t('codeReviewer.computeNotice.paidDescription')}
              </Text>
              <Text className="text-sm text-foreground">
                {t('codeReviewer.computeNotice.paidUsage', {
                  rate: formatPriceOrUnavailable(state.hourlyUsd),
                })}
              </Text>
            </>
          )}
        </View>
      </View>
    </Card>
  );
}

export function useCodeReviewComputeNotice({
  organizationId,
  repositoryType,
  allocation = null,
  enabled = true,
}: Readonly<{
  organizationId?: string;
  repositoryType: 'github' | 'gitlab' | 'bitbucket';
  allocation?: string | null;
  enabled?: boolean;
}>) {
  const trpc = useTRPC();
  const offers = useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: organizationId ?? '',
      repositoryType,
      capability: 'review',
    }),
    enabled: enabled && organizationId !== undefined && allocation !== null,
  });
  const kind = reviewComputeNoticeKind(allocation, offers.data);
  const ratePlan = reviewComputeRatePlan({ organizationId, allocation, kind });
  const defaultRate = useQuery({
    ...trpc.computeBilling.codeReviewRate.queryOptions({ organizationId }),
    enabled: enabled && ratePlan.defaultEnabled,
  });
  const allocationRate = useQuery({
    ...trpc.computeBilling.codeReviewRate.queryOptions({
      organizationId,
      ...(ratePlan.allocation === undefined ? {} : { allocation: ratePlan.allocation }),
    }),
    enabled: enabled && ratePlan.allocationEnabled,
  });
  const activeRate = ratePlan.active === 'allocation' ? allocationRate : defaultRate;
  const offersPending =
    enabled && allocation !== null && organizationId !== undefined && offers.isPending;
  const activeRatePending = enabled && kind !== undefined && activeRate.isPending;
  const isLoading = offersPending || activeRatePending;
  const state = enabled
    ? resolveCodeReviewComputeNoticeState({
        organizationId,
        allocation,
        kind,
        offers: { isPending: offers.isPending, isError: offers.isError },
        rate: activeRate.data,
        rateError: activeRate.isError,
      })
    : null;

  return {
    state,
    isLoading,
    onRetry: () => {
      void activeRate.refetch();
    },
  };
}
