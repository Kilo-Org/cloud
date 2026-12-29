/* eslint-disable max-lines -- one compute selector owns the four read states, selection rows, and inline save refusal */
import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type Href } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { RefusalStatus } from '@/components/refusal-status';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Cpu } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import {
  buildReviewComputeChoices,
  headingWithoutTrailingStop,
  type ReviewComputeChoice,
  reviewComputeSavedNotice,
} from '@/lib/code-reviewer-compute';
import { isolateBidiText } from '@/lib/bidi';
import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { reviewerSaveFailure } from '@/lib/code-reviewer-save-error';
import {
  reviewerOrganizationId,
  useReviewConfig,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerCompute } from '@/lib/hooks/use-reviewer-compute';
import { useReviewerScopeTitle } from '@/lib/hooks/use-reviewer-scope-title';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import {
  type TrialRefusalAction,
  useCanManageBilling,
  useTrialRefusalAction,
} from '@/lib/trial-refusal';
import { cn } from '@/lib/utils';

type ComputeFailure = {
  message: string;
  retryable: boolean;
  retrying: boolean;
  action: TrialRefusalAction | undefined;
  onRetry: () => void;
};

type ComputeScreenBody =
  | { kind: 'loading' }
  | { kind: 'empty' }
  | { kind: 'error'; variant: 'server' | 'offline'; onRetry: () => void; isRetrying: boolean }
  | {
      kind: 'ready';
      choices: readonly ReviewComputeChoice[];
      selected: SandboxAllocation | null;
      pending: { allocation: SandboxAllocation | null } | null;
      onSelect: (allocation: SandboxAllocation | null) => void;
      notice: string | null;
      failure: ComputeFailure | null;
    };

/**
 * Development fixture entry point for the Compute selector's fixed states.
 * Production screens reach it only through `ComputeScreen`.
 */
export function ComputeScreenView({
  subtitle,
  body,
}: Readonly<{ subtitle: string; body: ComputeScreenBody }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const title = t('codeReviewer.compute.title');

  if (body.kind === 'error') {
    const retryError = body.onRetry;
    const errorTitle = headingWithoutTrailingStop(
      t(body.variant === 'offline' ? 'queryError.offlineTitle' : 'queryError.serverTitle')
    );
    return (
      <ReviewerErrorScreen
        title={title}
        subtitle={subtitle}
        errorTitle={errorTitle}
        variant={body.variant}
        onRetry={retryError}
        isRetrying={body.isRetrying}
      />
    );
  }

  if (body.kind === 'loading') {
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={title} subtitle={subtitle} />
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          <Text variant="muted">{t('codeReviewer.compute.description')}</Text>
          <RadioGroup label={title}>
            <RowGroup>
              <RowSkeleton />
              <RowSkeleton />
              <RowSkeleton />
            </RowGroup>
          </RadioGroup>
        </TabScreenScrollView>
      </View>
    );
  }

  if (body.kind === 'empty') {
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={title} subtitle={subtitle} />
        <EmptyState
          icon={Cpu}
          title={t('codeReviewer.compute.emptyTitle')}
          description={t('codeReviewer.compute.emptyDescription')}
        />
      </View>
    );
  }

  const failureRetry = body.failure?.onRetry;

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={title} subtitle={subtitle} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <Text variant="muted">{t('codeReviewer.compute.description')}</Text>
        <RadioGroup label={title}>
          <RowGroup>
            <View className="relative">
              <ChoiceRow
                label={t('codeReviewer.compute.defaultOption')}
                selected={body.selected === null}
                disabled={body.pending !== null}
                busy={body.pending?.allocation === null}
                onPress={() => {
                  body.onSelect(null);
                }}
              />
              {body.pending?.allocation === null && (
                <View className="absolute inset-y-0 right-0 justify-center" pointerEvents="none">
                  <ActivityIndicator size="small" color={colors.mutedForeground} />
                </View>
              )}
            </View>
            {body.choices.map(choice => (
              <View key={choice.allocation} className="relative">
                <ChoiceRow
                  label={choice.label}
                  description={
                    choice.unavailableReason === undefined
                      ? undefined
                      : isolateBidiText(choice.unavailableReason)
                  }
                  selected={body.selected === choice.allocation}
                  disabled={body.pending !== null || choice.unavailableReason !== undefined}
                  busy={body.pending?.allocation === choice.allocation}
                  onPress={() => {
                    body.onSelect(choice.allocation);
                  }}
                />
                {body.pending?.allocation === choice.allocation && (
                  <View className="absolute inset-y-0 right-0 justify-center" pointerEvents="none">
                    <ActivityIndicator size="small" color={colors.mutedForeground} />
                  </View>
                )}
              </View>
            ))}
          </RowGroup>
        </RadioGroup>
        <AccessibleStatus message={body.notice} tone="status" className="text-sm" />
        {body.failure !== null && (
          <View className="gap-3 rounded-xl bg-warn-tile-bg p-4">
            <RefusalStatus
              message={body.failure.message}
              action={body.failure.action}
              className="text-sm font-medium text-foreground"
            />
            {body.failure.retryable && (
              <Button
                variant="outline"
                size="sm"
                className={cn(STATE_ACTION_CLASS, 'mt-3 self-start')}
                loading={body.failure.retrying}
                accessibilityLabel={t('common.retry')}
                onPress={() => {
                  failureRetry?.();
                }}
              >
                <Text>{t('common.retry')}</Text>
              </Button>
            )}
          </View>
        )}
      </TabScreenScrollView>
    </View>
  );
}

export function ComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  if (isPersonal(scope)) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <OrgComputeScreen scope={scope} platform={platform} />;
}

function OrgComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  const config = useReviewConfig(scope, platform);
  const offers = useReviewerCompute(scope, platform);
  const configBody = useQueryBodyState(config);
  const offersBody = useQueryBodyState(offers);
  const save = useSaveReviewConfig(scope, platform);
  const popOnce = usePopOnce();
  const organizationId = reviewerOrganizationId(scope);
  const canManageBilling = useCanManageBilling(organizationId);
  const [pending, setPending] = useState<{ allocation: SandboxAllocation | null } | null>(null);
  const [failure, setFailure] = useState<{
    error: unknown;
    allocation: SandboxAllocation | null;
  } | null>(null);
  const billingAction = useTrialRefusalAction(
    failure !== null && isTrialExpiredRefusal(failure.error),
    organizationId
  );

  const configFailure = queryBodyFailure(configBody, config.isFetching);
  const offersFailure = queryBodyFailure(offersBody, offers.isFetching);
  const errorFailure = configFailure ?? offersFailure;
  if (errorFailure) {
    return (
      <ComputeScreenView
        subtitle={scopeTitle}
        body={{
          kind: 'error',
          variant: errorFailure.variant,
          onRetry: errorFailure.onRetry,
          isRetrying: errorFailure.isRetrying,
        }}
      />
    );
  }
  if (configBody.body.status === 'loading' || offersBody.body.status === 'loading') {
    return <ComputeScreenView subtitle={scopeTitle} body={{ kind: 'loading' }} />;
  }

  const capabilities = offers.data;
  const configData = config.data;
  if (capabilities === undefined || configData === undefined) {
    return <ComputeScreenView subtitle={scopeTitle} body={{ kind: 'loading' }} />;
  }

  const savedAllocation = configData.sandboxAllocation ?? null;
  const choices = buildReviewComputeChoices(capabilities, savedAllocation);
  if (choices.length === 0 && savedAllocation === null && pending === null) {
    return <ComputeScreenView subtitle={scopeTitle} body={{ kind: 'empty' }} />;
  }
  const notice = reviewComputeSavedNotice(choices, savedAllocation);

  const handleSelect = async (allocation: SandboxAllocation | null) => {
    setPending({ allocation });
    setFailure(current => (current?.allocation === allocation ? current : null));
    try {
      await save.mutateAsync({ sandboxAllocation: allocation });
      popOnce();
    } catch (error) {
      setFailure({ error, allocation });
    } finally {
      setPending(null);
    }
  };

  const failureReport =
    failure === null
      ? null
      : reviewerSaveFailure(failure.error, t('codeReviewer.configSaveFailed'), canManageBilling);
  const failureView: ComputeFailure | null =
    failure === null || failureReport === null
      ? null
      : {
          message: failureReport.message,
          retryable: failureReport.retryable,
          retrying: pending !== null && pending.allocation === failure.allocation,
          action: billingAction,
          onRetry: () => {
            void handleSelect(failure.allocation);
          },
        };

  return (
    <ComputeScreenView
      subtitle={scopeTitle}
      body={{
        kind: 'ready',
        choices,
        selected: savedAllocation,
        pending,
        onSelect: allocation => {
          void handleSelect(allocation);
        },
        notice,
        failure: failureView,
      }}
    />
  );
}
