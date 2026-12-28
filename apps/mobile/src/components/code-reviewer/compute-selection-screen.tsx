import { type Href } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Server } from '@/components/ui/icons';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import {
  buildReviewComputeChoices,
  type ReviewComputeAllocation,
  type ReviewComputeCapabilities,
  type ReviewComputeChoice,
  type ReviewComputeUnavailableReason,
} from '@/lib/code-reviewer-compute';
import {
  isPersonal,
  useReviewComputeCapabilities,
  useReviewConfig,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { CODE_REVIEWER_HOME_PATH } from '@/lib/profile-agent-navigation';

const SKELETON_ROWS = [0, 1, 2] as const;

const UNAVAILABLE_REASON_KEYS = {
  'selection-disabled': 'codeReviewer.compute.reasonSelectionDisabled',
  'not-offered': 'codeReviewer.compute.reasonNotOffered',
  'kilo-hosted': 'codeReviewer.compute.reasonKiloHosted',
  'unsupported-provider': 'codeReviewer.compute.reasonUnsupportedProvider',
} as const satisfies Record<Exclude<ReviewComputeUnavailableReason['kind'], 'reported'>, string>;

type ComputeSelectionLoadFailure = {
  variant: 'server' | 'offline';
  onRetry: () => void;
  isRetrying: boolean;
};

type ComputeSelectionViewProps = {
  isLoading: boolean;
  loadFailure: ComputeSelectionLoadFailure | null;
  choices: readonly ReviewComputeChoice[];
  savedAllocation: ReviewComputeAllocation | null;
  disabled?: boolean;
  onSelect: (allocation: ReviewComputeAllocation | null) => Promise<void>;
};

/**
 * Organization-only Code Reviewer Compute picker. Kilo default clears the
 * saved allocation; an offered BYOC allocation saves its canonical key.
 * Personal scopes never mount this screen.
 */
export function ComputeSelectionScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: 'github' | 'gitlab' | 'bitbucket' }>) {
  if (isPersonal(scope)) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <OrganizationComputeSelectionScreen scope={scope} platform={platform} />;
}

function OrganizationComputeSelectionScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: 'github' | 'gitlab' | 'bitbucket' }>) {
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const capabilities = useReviewComputeCapabilities(scope, platform);
  const capabilitiesBody = useQueryBodyState(capabilities);
  const save = useSaveReviewConfig(scope, platform);
  const popOnce = usePopOnce();
  const failures = [
    queryBodyFailure(configBody, config.isFetching),
    queryBodyFailure(capabilitiesBody, capabilities.isFetching),
  ].filter(failure => failure !== null);
  const failure: ComputeSelectionLoadFailure | null =
    failures.length === 0
      ? null
      : {
          variant: failures.some(candidate => candidate.variant === 'offline')
            ? 'offline'
            : 'server',
          onRetry: () => {
            for (const failedRead of failures) {
              failedRead.onRetry();
            }
          },
          isRetrying: failures.some(candidate => candidate.isRetrying),
        };
  const isLoading =
    failure === null &&
    (configBody.body.status === 'loading' || capabilitiesBody.body.status === 'loading');
  const savedAllocation: ReviewComputeAllocation | null = config.data?.sandboxAllocation ?? null;
  const capabilityData: ReviewComputeCapabilities | undefined = capabilities.data;
  const choices = buildReviewComputeChoices(capabilityData, savedAllocation);
  const select = async (allocation: ReviewComputeAllocation | null) => {
    await save.mutateAsync({ sandboxAllocation: allocation });
    popOnce();
  };

  return (
    <ComputeSelectionView
      isLoading={isLoading}
      loadFailure={failure}
      choices={choices}
      savedAllocation={savedAllocation}
      onSelect={select}
    />
  );
}

/**
 * The four-state Compute picker view. The connected screen owns the queries and
 * save; the design-gate fixture renders fixed choices for each state.
 */
export function ComputeSelectionView({
  isLoading,
  loadFailure,
  choices,
  savedAllocation,
  disabled = false,
  onSelect,
}: Readonly<ComputeSelectionViewProps>) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<{ allocation: ReviewComputeAllocation | null } | null>(
    null
  );
  const [saveFailed, setSaveFailed] = useState(false);
  const title = t('codeReviewer.compute.title');
  const reasonMessage = (reason: ReviewComputeUnavailableReason) =>
    reason.kind === 'reported' ? reason.message : t(UNAVAILABLE_REASON_KEYS[reason.kind]);
  const select = async (allocation: ReviewComputeAllocation | null) => {
    if (disabled || pending !== null) {
      return;
    }
    setPending({ allocation });
    setSaveFailed(false);
    try {
      await onSelect(allocation);
    } catch {
      setSaveFailed(true);
    } finally {
      setPending(null);
    }
  };

  if (loadFailure !== null) {
    return (
      <ReviewerErrorScreen
        title={title}
        errorTitle={t('codeReviewer.compute.loadFailed')}
        variant={loadFailure.variant}
        onRetry={() => {
          loadFailure.onRetry();
        }}
        isRetrying={loadFailure.isRetrying}
      />
    );
  }

  const header = <ScreenHeader title={title} backFallback={CODE_REVIEWER_HOME_PATH} />;

  if (isLoading) {
    return (
      <View className="flex-1 bg-background">
        {header}
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          <Text variant="muted" className="text-sm">
            {t('codeReviewer.compute.description')}
          </Text>
          <RadioGroup label={title}>
            <RowGroup>
              {SKELETON_ROWS.map(index => (
                <RowSkeleton key={index} subtitle />
              ))}
            </RowGroup>
          </RadioGroup>
        </TabScreenScrollView>
      </View>
    );
  }

  if (choices.length === 0 && savedAllocation === null) {
    return (
      <View className="flex-1 bg-background">
        {header}
        <EmptyState
          icon={Server}
          title={t('codeReviewer.compute.emptyTitle')}
          description={t('codeReviewer.compute.emptyDescription')}
        />
      </View>
    );
  }

  const savedChoice =
    savedAllocation === null
      ? undefined
      : choices.find(choice => choice.allocation === savedAllocation);
  const savedUnavailable = savedChoice?.unavailableReason;
  const rowsDisabled = disabled || pending !== null;

  return (
    <View className="flex-1 bg-background">
      {header}
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <Text variant="muted" className="text-sm">
          {t('codeReviewer.compute.description')}
        </Text>
        <RadioGroup label={title}>
          <RowGroup>
            <ChoiceRow
              label={t('codeReviewer.compute.kiloDefault')}
              description={t('codeReviewer.compute.kiloDefaultDescription')}
              selected={savedAllocation === null}
              disabled={rowsDisabled}
              busy={pending !== null && pending.allocation === null}
              onPress={() => {
                void select(null);
              }}
            />
            {choices.map(choice => {
              const reason = choice.unavailableReason;
              return (
                <ChoiceRow
                  key={choice.allocation}
                  label={choice.label}
                  description={reason === undefined ? undefined : reasonMessage(reason)}
                  selected={savedAllocation === choice.allocation}
                  disabled={rowsDisabled || reason !== undefined}
                  busy={pending !== null && pending.allocation === choice.allocation}
                  onPress={() => {
                    if (reason === undefined) {
                      void select(choice.allocation);
                    }
                  }}
                />
              );
            })}
          </RowGroup>
        </RadioGroup>
        {savedUnavailable !== undefined && (
          <AccessibleStatus
            tone="status"
            message={t('codeReviewer.compute.savedUnavailable', {
              reason: reasonMessage(savedUnavailable),
            })}
          />
        )}
        <AccessibleStatus message={saveFailed ? t('codeReviewer.configSaveFailed') : null} />
      </TabScreenScrollView>
    </View>
  );
}
