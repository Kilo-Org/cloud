import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Cpu } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import {
  type ReviewComputeChoice,
  reviewComputeChoicesForSaved,
  shouldShowReviewCompute,
} from '@/lib/code-reviewer-compute';
import { reviewerSaveFailure } from '@/lib/code-reviewer-save-error';
import { useReviewConfig, useSaveReviewConfig } from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewComputeOffers } from '@/lib/hooks/use-review-compute-offers';
import { useReviewerScopeTitle } from '@/lib/hooks/use-reviewer-scope-title';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { CODE_REVIEWER_HOME_PATH } from '@/lib/profile-agent-navigation';
import { cn } from '@/lib/utils';

type ComputeAllocation = ReviewComputeChoice['allocation'];

type ComputeScreenPhase =
  | { kind: 'loading' }
  | { kind: 'error'; variant: QueryErrorVariant; onRetry: () => void; isRetrying: boolean }
  | { kind: 'empty' }
  | {
      kind: 'ready';
      choices: readonly ReviewComputeChoice[];
      selectedAllocation: ComputeAllocation | null;
      pending: { allocation: ComputeAllocation | null } | null;
      failure: { message: string; retryable: boolean; onRetry: () => void } | null;
      onSelect: (allocation: ComputeAllocation | null) => void;
    };

/**
 * The Compute picker's one presentational surface: the route feeds it live
 * reads and the design-gate fixture renders each state directly from it.
 */
export function ComputeScreenView({
  subtitle,
  phase,
}: Readonly<{ subtitle: string; phase: ComputeScreenPhase }>) {
  const { t } = useTranslation();
  const ready = phase.kind === 'ready' ? phase : null;
  const pending = ready?.pending ?? null;
  const selectedAllocation = ready?.selectedAllocation ?? null;
  const selectedChoice =
    selectedAllocation === null
      ? undefined
      : ready?.choices.find(choice => choice.allocation === selectedAllocation);
  const savedUnavailableReason = selectedChoice?.unavailableReason;
  const failure = ready?.failure ?? null;
  const shell = (body: ReactNode) => (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.compute.title')} subtitle={subtitle} />
      {body}
    </View>
  );

  if (phase.kind === 'error') {
    return shell(
      <QueryError
        variant={phase.variant}
        title={t('codeReviewer.compute.couldNotLoad')}
        onRetry={() => {
          phase.onRetry();
        }}
        isRetrying={phase.isRetrying}
      />
    );
  }
  if (phase.kind === 'empty') {
    return shell(
      <EmptyState
        icon={Cpu}
        title={t('codeReviewer.compute.emptyTitle')}
        description={t('codeReviewer.compute.emptyDescription')}
      />
    );
  }
  if (phase.kind === 'loading') {
    return shell(
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <Skeleton className="h-4 w-72 max-w-full rounded bg-muted-soft" />
        <RowGroup>
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
          <RowSkeleton subtitle />
        </RowGroup>
      </TabScreenScrollView>
    );
  }

  return shell(
    <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
      <Text variant="muted">{t('codeReviewer.compute.description')}</Text>
      <RadioGroup label={t('codeReviewer.compute.title')}>
        <RowGroup>
          <ChoiceRow
            label={t('codeReviewer.compute.kiloDefault')}
            description={t('codeReviewer.compute.kiloDefaultDescription')}
            selected={phase.selectedAllocation === null}
            disabled={pending !== null}
            busy={pending?.allocation === null}
            onPress={() => {
              phase.onSelect(null);
            }}
          />
          {phase.choices.map(choice => (
            <ChoiceRow
              key={choice.allocation}
              label={choice.label}
              description={choice.unavailableReason}
              selected={phase.selectedAllocation === choice.allocation}
              disabled={choice.unavailableReason !== undefined || pending !== null}
              busy={pending?.allocation === choice.allocation}
              onPress={() => {
                phase.onSelect(choice.allocation);
              }}
            />
          ))}
        </RowGroup>
      </RadioGroup>
      {savedUnavailableReason !== undefined ? (
        <AccessibleStatus
          tone="status"
          className="text-sm"
          message={t('codeReviewer.compute.savedUnavailable', {
            reason: savedUnavailableReason,
          })}
        />
      ) : null}
      {failure !== null ? (
        <View className="gap-3 rounded-xl bg-warn-tile-bg p-4">
          <AccessibleStatus tone="warn" className="text-sm font-medium" message={failure.message} />
          {failure.retryable ? (
            <Button
              variant="outline"
              size="sm"
              className={cn(STATE_ACTION_CLASS, 'mt-3 self-start')}
              loading={pending !== null}
              accessibilityLabel={t('common.retry')}
              onPress={() => {
                failure.onRetry();
              }}
            >
              <Text>{t('common.retry')}</Text>
            </Button>
          ) : null}
        </View>
      ) : null}
    </TabScreenScrollView>
  );
}

/**
 * Organization-only Code Reviewer compute selection. Personal accounts keep the
 * dedicated Kilo review container and never reach this settings route.
 */
export function ComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  if (isPersonal(scope)) {
    return <InvalidRouteState backTo={CODE_REVIEWER_HOME_PATH} />;
  }
  return <OrganizationComputeScreen scope={scope} platform={platform} />;
}

function OrganizationComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  const config = useReviewConfig(scope, platform);
  const offers = useReviewComputeOffers(scope, platform);
  const configBody = useQueryBodyState(config);
  const offersBody = useQueryBodyState(offers);
  const save = useSaveReviewConfig(scope, platform);
  const popOnce = usePopOnce();
  const [pending, setPending] = useState<{ allocation: ComputeAllocation | null } | null>(null);
  const [failure, setFailure] = useState<{
    error: unknown;
    allocation: ComputeAllocation | null;
  } | null>(null);

  const handleSelect = async (allocation: ComputeAllocation | null) => {
    if (pending !== null) {
      return;
    }
    setPending({ allocation });
    // Retrying keeps the explanation up rather than blinking it away while the
    // same request runs again.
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

  const failureSurface =
    queryBodyFailure(configBody, config.isFetching) ??
    queryBodyFailure(offersBody, offers.isFetching);
  if (failureSurface !== null) {
    return (
      <ComputeScreenView
        subtitle={scopeTitle}
        phase={{
          kind: 'error',
          variant: failureSurface.variant,
          onRetry: failureSurface.onRetry,
          isRetrying: failureSurface.isRetrying,
        }}
      />
    );
  }

  if (configBody.body.status !== 'ready' || offersBody.body.status !== 'ready') {
    return <ComputeScreenView subtitle={scopeTitle} phase={{ kind: 'loading' }} />;
  }

  const savedAllocation = config.data?.sandboxAllocation ?? null;
  const capabilities = offers.data;
  if (!shouldShowReviewCompute(capabilities, savedAllocation)) {
    return <ComputeScreenView subtitle={scopeTitle} phase={{ kind: 'empty' }} />;
  }

  const choices = reviewComputeChoicesForSaved(capabilities, savedAllocation);
  let failurePhase: { message: string; retryable: boolean; onRetry: () => void } | null = null;
  if (failure !== null) {
    const report = reviewerSaveFailure(failure.error, t('codeReviewer.configSaveFailed'));
    const failedAllocation = failure.allocation;
    failurePhase = {
      message: report.message,
      retryable: report.retryable,
      onRetry: () => {
        void handleSelect(failedAllocation);
      },
    };
  }

  return (
    <ComputeScreenView
      subtitle={scopeTitle}
      phase={{
        kind: 'ready',
        choices,
        selectedAllocation: savedAllocation,
        pending,
        failure: failurePhase,
        onSelect: allocation => {
          void handleSelect(allocation);
        },
      }}
    />
  );
}
