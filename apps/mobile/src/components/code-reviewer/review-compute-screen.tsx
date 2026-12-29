/* eslint-disable max-lines -- the compute view and its organization screen keep the four read states and the save failure retry together */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { RefusalStatus } from '@/components/refusal-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { AlertTriangle, Cpu } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { TabScreenScrollView } from '@/components/tab-screen';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import {
  type ReviewComputeAllocation,
  type ReviewComputeChoice,
  reviewComputeChoicesWithSaved,
  shouldShowReviewComputeRow,
} from '@/lib/code-reviewer-compute';
import { reviewerSaveFailure } from '@/lib/code-reviewer-save-error';
import {
  reviewerOrganizationId,
  useReviewConfig,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerComputeOptions } from '@/lib/hooks/use-reviewer-compute';
import { useReviewerScopeTitle } from '@/lib/hooks/use-reviewer-scope-title';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import {
  type TrialRefusalAction,
  useCanManageBilling,
  useTrialRefusalAction,
} from '@/lib/trial-refusal';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

type ComputeReadyFailure = {
  message: string;
  retryable: boolean;
  action?: TrialRefusalAction;
};

type ComputeSelection = ReviewComputeAllocation | null;

type ComputeScreenState =
  | { kind: 'loading' }
  | { kind: 'empty' }
  | {
      kind: 'error';
      variant: 'server' | 'offline';
      onRetry: () => void;
      isRetrying: boolean;
    }
  | {
      kind: 'ready';
      choices: ReviewComputeChoice[];
      selected: ComputeSelection;
      notice: string | null;
      disabled: boolean;
      /** `undefined` when no selection is in flight; `null` while clearing to Kilo default. */
      pending: ComputeSelection | undefined;
      failure: ComputeReadyFailure | null;
      retryInFlight: boolean;
      onSelect: (allocation: ComputeSelection) => void;
      onRetry: () => void;
    };

export function ReviewComputeView({
  title,
  subtitle,
  state,
}: Readonly<{ title: string; subtitle?: string; state: ComputeScreenState }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  if (state.kind === 'error') {
    return (
      <ReviewerErrorScreen
        title={title}
        subtitle={subtitle}
        // Headings omit terminal punctuation; some localized error titles add
        // a sentence period that the English heading does not carry.
        errorTitle={t('queryError.serverTitle').replace(/[.。]+$/u, '')}
        variant={state.variant}
        onRetry={() => {
          state.onRetry();
        }}
        isRetrying={state.isRetrying}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={title} subtitle={subtitle} />
      {state.kind === 'empty' ? (
        <EmptyState
          icon={Cpu}
          title={t('codeReviewer.compute.emptyTitle')}
          description={t('codeReviewer.compute.emptyDescription')}
        />
      ) : (
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          {state.kind === 'loading' ? (
            <RowGroup>
              <RowSkeleton subtitle />
              <RowSkeleton subtitle />
            </RowGroup>
          ) : (
            <>
              <View className="gap-2">
                <Text variant="muted">{t('codeReviewer.compute.description')}</Text>
                {state.notice !== null && (
                  <View className="flex-row items-start gap-2 rounded-xl border border-warn-tile-border bg-warn-tile-bg p-3">
                    <AlertTriangle size={16} color={colors.warn} />
                    <AccessibleStatus
                      message={state.notice}
                      tone="warn"
                      className="min-w-0 flex-1 text-sm"
                    />
                  </View>
                )}
              </View>
              <RadioGroup label={title}>
                <RowGroup>
                  <View className="relative">
                    <ChoiceRow
                      label={t('codeReviewer.compute.defaultLabel')}
                      selected={state.selected === null}
                      disabled={state.disabled || state.pending !== undefined}
                      busy={state.pending === null}
                      onPress={() => {
                        state.onSelect(null);
                      }}
                    />
                    {state.pending === null && (
                      <View
                        className="absolute inset-y-0 right-0 justify-center"
                        pointerEvents="none"
                      >
                        <ActivityIndicator size="small" color={colors.mutedForeground} />
                      </View>
                    )}
                  </View>
                  {state.choices.map(choice => (
                    <View key={choice.allocation} className="relative">
                      <ChoiceRow
                        label={choice.label}
                        description={choice.unavailableReason}
                        selected={state.selected === choice.allocation}
                        disabled={
                          state.disabled ||
                          choice.unavailableReason !== undefined ||
                          state.pending !== undefined
                        }
                        busy={state.pending === choice.allocation}
                        onPress={() => {
                          state.onSelect(choice.allocation);
                        }}
                      />
                      {state.pending === choice.allocation && (
                        <View
                          className="absolute inset-y-0 right-0 justify-center"
                          pointerEvents="none"
                        >
                          <ActivityIndicator size="small" color={colors.mutedForeground} />
                        </View>
                      )}
                    </View>
                  ))}
                </RowGroup>
              </RadioGroup>
              {state.failure !== null && (
                <View className="gap-3 rounded-xl bg-warn-tile-bg p-4">
                  <RefusalStatus
                    message={state.failure.message}
                    action={state.failure.action}
                    className="text-sm font-medium text-foreground"
                  />
                  {state.failure.retryable && (
                    <Button
                      variant="outline"
                      size="sm"
                      className={cn(STATE_ACTION_CLASS, 'mt-3 self-start')}
                      loading={state.retryInFlight}
                      accessibilityLabel={t('common.retry')}
                      onPress={() => {
                        state.onRetry();
                      }}
                    >
                      <Text>{t('common.retry')}</Text>
                    </Button>
                  )}
                </View>
              )}
            </>
          )}
        </TabScreenScrollView>
      )}
    </View>
  );
}

export function ReviewComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const computeOptions = useReviewerComputeOptions(scope, platform);
  const computeBody = useQueryBodyState(computeOptions, { restartable: !isPersonal(scope) });
  const save = useSaveReviewConfig(scope, platform);
  const popOnce = usePopOnce();
  const organizationId = reviewerOrganizationId(scope);
  const canManageBilling = useCanManageBilling(organizationId);
  const [pending, setPending] = useState<ComputeSelection | undefined>(undefined);
  const [failure, setFailure] = useState<{
    error: unknown;
    allocation: ComputeSelection;
  } | null>(null);
  const retryInFlight = failure !== null && pending === failure.allocation;
  const report =
    failure === null
      ? null
      : reviewerSaveFailure(failure.error, t('codeReviewer.configSaveFailed'), canManageBilling);
  const billingAction = useTrialRefusalAction(
    failure !== null && isTrialExpiredRefusal(failure.error),
    organizationId
  );
  const title = t('cloudAgent.compute.title');

  if (isPersonal(scope)) {
    return <ReviewComputeView title={title} subtitle={scopeTitle} state={{ kind: 'empty' }} />;
  }

  const configFailure = queryBodyFailure(configBody, config.isFetching);
  const computeFailure = queryBodyFailure(computeBody, computeOptions.isFetching);
  const readFailure = configFailure ?? computeFailure;
  if (readFailure !== null) {
    return (
      <ReviewComputeView
        title={title}
        subtitle={scopeTitle}
        state={{
          kind: 'error',
          variant: readFailure.variant,
          onRetry: readFailure.onRetry,
          isRetrying: readFailure.isRetrying,
        }}
      />
    );
  }

  const data = config.data;
  const capabilities = computeOptions.data;
  if (
    configBody.body.status !== 'ready' ||
    computeBody.body.status !== 'ready' ||
    data == null ||
    capabilities == null
  ) {
    return <ReviewComputeView title={title} subtitle={scopeTitle} state={{ kind: 'loading' }} />;
  }

  const savedAllocation = data.sandboxAllocation ?? null;
  const choices = reviewComputeChoicesWithSaved(capabilities, savedAllocation);
  if (!shouldShowReviewComputeRow(choices, savedAllocation)) {
    return <ReviewComputeView title={title} subtitle={scopeTitle} state={{ kind: 'empty' }} />;
  }

  const savedChoice =
    savedAllocation === null
      ? undefined
      : choices.find(choice => choice.allocation === savedAllocation);
  const notice =
    savedAllocation !== null && savedChoice?.unavailableReason !== undefined
      ? t('codeReviewer.compute.savedUnavailable', { reason: savedChoice.unavailableReason })
      : null;

  const handleSelect = async (allocation: ComputeSelection) => {
    setPending(allocation);
    setFailure(current => (current?.allocation === allocation ? current : null));
    try {
      await save.mutateAsync({ sandboxAllocation: allocation });
      popOnce();
    } catch (error) {
      setFailure({ error, allocation });
    } finally {
      setPending(undefined);
    }
  };

  const failureState: ComputeReadyFailure | null =
    failure !== null && report !== null
      ? {
          message: report.message,
          retryable: report.retryable,
          ...(billingAction === undefined ? {} : { action: billingAction }),
        }
      : null;

  return (
    <ReviewComputeView
      title={title}
      subtitle={scopeTitle}
      state={{
        kind: 'ready',
        choices,
        selected: savedAllocation,
        notice,
        disabled: false,
        pending,
        failure: failureState,
        retryInFlight,
        onSelect: allocation => {
          void handleSelect(allocation);
        },
        onRetry: () => {
          if (failure !== null) {
            void handleSelect(failure.allocation);
          }
        },
      }}
    />
  );
}
