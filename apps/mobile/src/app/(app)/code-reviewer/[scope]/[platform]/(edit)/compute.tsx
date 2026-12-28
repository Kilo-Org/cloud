import { type Href } from 'expo-router';
import { useTranslation } from 'react-i18next';

import {
  type ComputeAllocationChoice,
  ComputeAllocationScreen,
} from '@/components/code-reviewer/compute-allocation-screen';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import {
  isPersonal,
  normalizeReviewerComputeOptions,
  reviewerComputeAllocationLabel,
  type ReviewerPlatform,
  reviewerSandboxAllocation,
} from '@/lib/code-reviewer-config';
import {
  reviewerOrganizationId,
  useReviewConfig,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerComputeOptions } from '@/lib/hooks/use-reviewer-compute-options';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';
import { encodeRouteSegment } from '@/lib/route-params';

export default function ComputeAllocationRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  if (isPersonal(params.scope)) {
    return (
      <InvalidRouteState
        backTo={
          `/(app)/code-reviewer/${encodeRouteSegment(params.scope)}/${encodeRouteSegment(params.platform)}` as Href
        }
      />
    );
  }
  return <ComputeAllocationRouteScreen scope={params.scope} platform={params.platform} />;
}

function ComputeAllocationRouteScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const title = t('codeReviewer.compute.title');
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const computeOptions = useReviewerComputeOptions(scope);
  const optionsBody = useQueryBodyState(computeOptions);
  const save = useSaveReviewConfig(scope, platform);

  const configFailure = queryBodyFailure(configBody, config.isFetching);
  if (configFailure) {
    return (
      <ReviewerErrorScreen
        title={title}
        variant={configFailure.variant}
        onRetry={() => {
          configFailure.onRetry();
        }}
        isRetrying={configFailure.isRetrying}
      />
    );
  }

  const optionsFailure = queryBodyFailure(optionsBody, computeOptions.isFetching);
  const savedAllocation = config.data ? reviewerSandboxAllocation(config.data) : null;
  const choices: ComputeAllocationChoice[] = normalizeReviewerComputeOptions(
    computeOptions.data
  ).map(option => {
    const choice: ComputeAllocationChoice = {
      value: option.allocation,
      label: option.label,
    };
    if (option.unavailableReason !== undefined) {
      choice.unavailableReason = option.unavailableReason;
    }
    return choice;
  });
  if (savedAllocation !== null && !choices.some(choice => choice.value === savedAllocation)) {
    choices.push({
      value: savedAllocation,
      label: reviewerComputeAllocationLabel(savedAllocation),
      unavailableReason: t('codeReviewer.compute.notOffered'),
    });
  }

  return (
    <ComputeAllocationScreen
      title={title}
      choices={choices}
      selected={savedAllocation}
      loading={configBody.body.status === 'loading' || optionsBody.body.status === 'loading'}
      error={
        optionsFailure
          ? {
              variant: optionsFailure.variant,
              onRetry: optionsFailure.onRetry,
              isRetrying: optionsFailure.isRetrying,
            }
          : null
      }
      onSelect={value => save.mutateAsync({ sandboxAllocation: value })}
      organizationId={reviewerOrganizationId(scope)}
    />
  );
}
