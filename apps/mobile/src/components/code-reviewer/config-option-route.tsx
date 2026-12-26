import { type Href } from 'expo-router';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { OptionList } from '@/components/code-reviewer/option-list';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import {
  type ConfigPatch,
  type ReviewConfigData,
  type ReviewerPlatform,
} from '@/lib/code-reviewer-config';
import {
  reviewerOrganizationId,
  useReviewConfig,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

type ConfigOptionRouteProps<T extends string> = {
  title: string;
  options: readonly T[];
  select: (data: ReviewConfigData) => T | undefined;
  labels: Readonly<Record<T, string>>;
  descriptions: Readonly<Record<T, string>>;
  buildPatch: (value: T) => ConfigPatch;
};

export function ConfigOptionRoute<T extends string>(props: Readonly<ConfigOptionRouteProps<T>>) {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ConfigOptionScreen {...props} scope={params.scope} platform={params.platform} />;
}

function ConfigOptionScreen<T extends string>({
  title,
  options,
  select,
  labels,
  descriptions,
  buildPatch,
  scope,
  platform,
}: Readonly<ConfigOptionRouteProps<T> & { scope: string; platform: ReviewerPlatform }>) {
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const save = useSaveReviewConfig(scope, platform);
  const failure = queryBodyFailure(configBody, config.isFetching);

  if (failure) {
    // A config read that failed, or one that stayed pending with nothing in
    // flight even after its automatic restart, would otherwise leave every
    // row disabled with no explanation and no action that resolves it.
    return (
      <ReviewerErrorScreen
        title={title}
        variant={failure.variant}
        onRetry={() => {
          failure.onRetry();
        }}
        isRetrying={failure.isRetrying}
      />
    );
  }

  return (
    <OptionList
      title={title}
      options={options}
      selected={config.data ? select(config.data) : undefined}
      labels={labels}
      descriptions={descriptions}
      disabled={configBody.body.status !== 'ready'}
      organizationId={reviewerOrganizationId(scope)}
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      onSelect={value => save.mutateAsync(buildPatch(value))}
    />
  );
}
