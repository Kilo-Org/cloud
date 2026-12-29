import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type Href } from 'expo-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ComputeSection } from '@/components/code-reviewer/compute-section';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { EmptyState } from '@/components/empty-state';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Server } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import {
  reviewComputeChoices,
  savedReviewComputeChoice,
  savedReviewComputeReason,
} from '@/lib/code-reviewer-compute';
import { reviewerSaveFailure } from '@/lib/code-reviewer-save-error';
import { useReviewComputeOffers } from '@/lib/hooks/use-code-reviewer-compute';
import {
  useReviewConfig,
  useReviewerPermission,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';
import { useReviewerScopeTitle } from '@/lib/hooks/use-reviewer-scope-title';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useCanManageBilling } from '@/lib/trial-refusal';

export default function CodeReviewerComputeRoute() {
  const params = useReviewerRouteParams();
  if (!params || isPersonal(params.scope)) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ComputeScreen scope={params.scope} platform={params.platform} />;
}

function ComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  const popOnce = usePopOnce();
  const permission = useReviewerPermission(scope);
  const canManageBilling = useCanManageBilling(scope);
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const offers = useReviewComputeOffers({ organizationId: scope, repositoryType: platform });
  const offersBody = useQueryBodyState(offers);
  const save = useSaveReviewConfig(scope, platform);
  const [pending, setPending] = useState<SandboxAllocation | null | undefined>(undefined);
  const [failure, setFailure] = useState<{
    error: unknown;
    allocation: SandboxAllocation | null;
  } | null>(null);
  const title = t('cloudAgent.compute.title');

  const configFailure = queryBodyFailure(configBody, config.isFetching);
  const offersFailure = queryBodyFailure(offersBody, offers.isFetching);

  if (configFailure !== null) {
    return (
      <ReviewerErrorScreen
        title={title}
        subtitle={scopeTitle}
        variant={configFailure.variant}
        onRetry={() => {
          configFailure.onRetry();
        }}
        isRetrying={configFailure.isRetrying}
      />
    );
  }

  if (offersFailure !== null) {
    return (
      <ReviewerErrorScreen
        title={title}
        subtitle={scopeTitle}
        variant={offersFailure.variant}
        onRetry={() => {
          offersFailure.onRetry();
        }}
        isRetrying={offersFailure.isRetrying}
      />
    );
  }

  const savedAllocation = config.data?.sandboxAllocation ?? null;
  const choices = reviewComputeChoices(offers.data);
  if (savedAllocation !== null && !choices.some(choice => choice.allocation === savedAllocation)) {
    choices.push(
      savedReviewComputeChoice(
        offers.data,
        savedAllocation,
        savedReviewComputeReason(offers.data, savedAllocation)
      )
    );
  }

  const current = savedAllocation;
  const handleSelect = async (allocation: SandboxAllocation | null) => {
    if (allocation === current) {
      return;
    }
    setPending(allocation);
    setFailure(null);
    try {
      await save.mutateAsync({ sandboxAllocation: allocation });
      popOnce();
    } catch (error) {
      setFailure({ error, allocation });
    } finally {
      setPending(undefined);
    }
  };

  const loading =
    configBody.body.status !== 'ready' || (offers.data === undefined && !offers.isError);
  const canEdit = permission.status === 'ready' && permission.canEdit;
  const report =
    failure === null
      ? null
      : reviewerSaveFailure(failure.error, t('codeReviewer.configSaveFailed'), canManageBilling);
  const empty = !loading && choices.length === 0 && savedAllocation === null;

  let body: ReactNode = null;
  if (loading) {
    body = (
      <RowGroup leadingTile>
        <RowSkeleton tile subtitle />
        <RowSkeleton tile subtitle />
        <RowSkeleton tile subtitle />
      </RowGroup>
    );
  } else if (empty) {
    body = (
      <EmptyState
        placement="top"
        align="start"
        icon={Server}
        title={t('codeReviewer.compute.emptyTitle')}
        description={t('codeReviewer.compute.emptyDescription')}
      />
    );
  } else {
    body = (
      <View className="gap-4">
        <ComputeSection
          choices={choices}
          savedAllocation={savedAllocation}
          value={savedAllocation}
          canEdit={canEdit && !save.isPending}
          busyAllocation={pending}
          onSelect={allocation => {
            void handleSelect(allocation);
          }}
        />
        {failure !== null && report !== null ? (
          <Card>
            <Text className="text-sm font-medium">{report.message}</Text>
            {report.retryable ? (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                disabled={pending !== undefined}
                accessibilityLabel={t('common.retry')}
                onPress={() => {
                  void handleSelect(failure.allocation);
                }}
              >
                <Text>{t('common.retry')}</Text>
              </Button>
            ) : null}
          </Card>
        ) : null}
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={title} subtitle={scopeTitle} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        {body}
      </TabScreenScrollView>
    </View>
  );
}
