import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { type QueryErrorVariant } from '@/components/query-error';
import { RefusalStatus } from '@/components/refusal-status';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Cpu } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { type ReviewerSandboxAllocation } from '@/lib/code-reviewer-config';
import { reviewerSaveFailure } from '@/lib/code-reviewer-save-error';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { CODE_REVIEWER_HOME_PATH } from '@/lib/profile-agent-navigation';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { useCanManageBilling, useTrialRefusalAction } from '@/lib/trial-refusal';
import { cn } from '@/lib/utils';

export type ComputeAllocationChoice = {
  /** `null` is the dedicated Kilo review compute. */
  value: ReviewerSandboxAllocation | null;
  label: string;
  description?: string;
  unavailableReason?: string;
};

type ComputeAllocationError = {
  variant: QueryErrorVariant;
  onRetry?: () => void;
  isRetrying?: boolean;
};

type ComputeAllocationScreenProps<TSaveResult> = {
  title: string;
  choices: readonly ComputeAllocationChoice[];
  selected: ReviewerSandboxAllocation | null;
  loading?: boolean;
  error?: ComputeAllocationError | null;
  onSelect: (value: ReviewerSandboxAllocation | null) => Promise<TSaveResult>;
  /**
   * The organization the save is made against, or null for a personal scope.
   * The role it resolves to decides the explanation a refused save shows: the
   * organization trial gate's copy offers the plan step to a billing role.
   */
  organizationId?: string | null;
};

/**
 * Full-screen organization compute allocation picker. Covers loading, empty,
 * error with retry, and the selectable list. Selecting saves and pops the
 * screen only after the save confirms; a rejected save keeps the surface up
 * with its localized explanation and a retry when sending it again can work.
 */
export function ComputeAllocationScreen<TSaveResult>({
  title,
  choices,
  selected,
  loading = false,
  error = null,
  onSelect,
  organizationId,
}: Readonly<ComputeAllocationScreenProps<TSaveResult>>) {
  const popOnce = usePopOnce();
  const colors = useThemeColors();
  const { t } = useTranslation();
  const canManageBilling = useCanManageBilling(organizationId);
  const [pending, setPending] = useState<{ value: ReviewerSandboxAllocation | null } | null>(null);
  // The rejection is kept raw rather than as its mapped copy: the explanation
  // and the step under it are re-derived on every render, so the role that
  // settles after the refusal paints both from the same answer.
  const [failure, setFailure] = useState<{
    error: unknown;
    value: ReviewerSandboxAllocation | null;
  } | null>(null);
  const retrying = failure !== null && pending !== null && failure.value === pending.value;
  const report =
    failure === null
      ? null
      : reviewerSaveFailure(failure.error, t('codeReviewer.configSaveFailed'), canManageBilling);
  const billingAction = useTrialRefusalAction(
    failure !== null && isTrialExpiredRefusal(failure.error),
    organizationId
  );

  const handleSelect = async (value: ReviewerSandboxAllocation | null) => {
    setPending({ value });
    setFailure(current => (current?.value === value ? current : null));
    try {
      await onSelect(value);
      popOnce();
    } catch (selectError) {
      setFailure({ error: selectError, value });
    } finally {
      setPending(null);
    }
  };

  if (error !== null) {
    // Keep the optional prop's value unchanged so an error without a retry
    // stays non-retriable; the lint handler-name rule needs the local alias.
    const handleRetry = error.onRetry;
    return (
      <ReviewerErrorScreen
        title={title}
        variant={error.variant}
        onRetry={handleRetry}
        isRetrying={error.isRetrying}
      />
    );
  }

  if (loading) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={CODE_REVIEWER_HOME_PATH} />
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          <RowGroup>
            {Array.from({ length: 3 }, (_, index) => (
              <RowSkeleton key={index} subtitle rowFrame />
            ))}
          </RowGroup>
        </TabScreenScrollView>
      </View>
    );
  }

  if (choices.length === 0) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} backFallback={CODE_REVIEWER_HOME_PATH} />
        <EmptyState
          icon={Cpu}
          title={t('codeReviewer.compute.emptyTitle')}
          description={t('codeReviewer.compute.emptyDescription')}
        />
      </View>
    );
  }

  const defaultChoice: ComputeAllocationChoice = {
    value: null,
    label: t('codeReviewer.compute.defaultLabel'),
    description: t('codeReviewer.compute.defaultDescription'),
  };
  const displayedChoices = [defaultChoice, ...choices];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} backFallback={CODE_REVIEWER_HOME_PATH} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <RadioGroup label={title}>
          <RowGroup>
            {displayedChoices.map(choice => {
              const unavailable = choice.unavailableReason !== undefined;
              const description = choice.unavailableReason ?? choice.description;
              const busy = pending !== null && pending.value === choice.value;
              return (
                <View key={choice.value ?? 'default'} className="relative">
                  <ChoiceRow
                    accessibleName={joinAccessibleName([choice.label, description])}
                    selected={selected === choice.value}
                    disabled={unavailable || pending !== null}
                    busy={busy}
                    onPress={() => {
                      void handleSelect(choice.value);
                    }}
                  >
                    {/* leading-[normal] leaves the line box to the font's natural
                        metrics, so Arabic ascenders stay inside the row's padding. */}
                    <Text
                      className={cn(
                        'text-sm font-medium leading-[normal]',
                        unavailable && 'text-muted-foreground'
                      )}
                    >
                      {choice.label}
                    </Text>
                    {description ? (
                      <Text variant="muted" className="mt-0.5 text-xs leading-[normal]">
                        {description}
                      </Text>
                    ) : null}
                  </ChoiceRow>
                  {busy && (
                    <View
                      className="absolute inset-y-0 right-0 justify-center"
                      pointerEvents="none"
                    >
                      <ActivityIndicator size="small" color={colors.mutedForeground} />
                    </View>
                  )}
                </View>
              );
            })}
          </RowGroup>
        </RadioGroup>
        {failure !== null && report !== null && (
          <View className="gap-3 rounded-xl bg-warn-tile-bg p-4">
            <RefusalStatus
              message={report.message}
              action={billingAction}
              className="text-sm font-medium text-foreground"
            />
            {report.retryable && (
              <Button
                variant="outline"
                size="sm"
                className={cn(STATE_ACTION_CLASS, 'mt-3 self-start')}
                loading={retrying}
                accessibilityLabel={t('common.retry')}
                onPress={() => {
                  void handleSelect(failure.value);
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
