import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { type Href } from 'expo-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ComputeEditor,
  type ComputeEditorFailure,
  ComputeEditorSkeleton,
} from '@/components/code-reviewer/compute-editor';
import { ReviewerErrorScreen } from '@/components/code-reviewer/reviewer-error-screen';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { EmptyState } from '@/components/empty-state';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Building2 } from '@/components/ui/icons';
import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { reviewComputeChoicesForSaved } from '@/lib/code-reviewer-compute';
import { reviewerSaveFailure } from '@/lib/code-reviewer-save-error';
import { useReviewConfig, useSaveReviewConfig } from '@/lib/hooks/use-code-reviewer';
import { useReviewerCompute } from '@/lib/hooks/use-reviewer-compute';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerPermission } from '@/lib/hooks/use-reviewer-permission';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';
import { useReviewerScopeTitle } from '@/lib/hooks/use-reviewer-scope-title';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { useCanManageBilling, useTrialRefusalAction } from '@/lib/trial-refusal';

type Selection = SandboxAllocation | null;

export default function ReviewComputeRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ComputeScreen scope={params.scope} platform={params.platform} />;
}

function ComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  if (isPersonal(scope)) {
    return <PersonalComputeRefusal scope={scope} />;
  }
  return <OrganizationComputeScreen scope={scope} platform={platform} />;
}

function PersonalComputeRefusal({ scope }: Readonly<{ scope: string }>) {
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('cloudAgent.compute.title')} subtitle={scopeTitle} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <EmptyState
          placement="top"
          icon={Building2}
          title={t('codeReviewer.compute.organizationOnlyTitle')}
          description={t('codeReviewer.compute.organizationOnlyExplanation')}
        />
      </TabScreenScrollView>
    </View>
  );
}

function OrganizationComputeScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const compute = useReviewerCompute(scope, platform);
  const computeBody = useQueryBodyState(compute);
  const save = useSaveReviewConfig(scope, platform);
  const permission = useReviewerPermission(scope);
  const popOnce = usePopOnce();
  const canManageBilling = useCanManageBilling(scope);
  const [pending, setPending] = useState<Selection | undefined>(undefined);
  const [failure, setFailure] = useState<{ error: unknown; selection: Selection } | null>(null);

  const configFailure = queryBodyFailure(configBody, config.isFetching);
  const computeFailure = queryBodyFailure(computeBody, compute.isFetching);
  const report =
    failure === null
      ? null
      : reviewerSaveFailure(failure.error, t('codeReviewer.configSaveFailed'), canManageBilling);
  const billingAction = useTrialRefusalAction(
    failure !== null && isTrialExpiredRefusal(failure.error),
    scope
  );
  const canEdit = permission.status !== 'ready' || permission.canEdit;
  const savedAllocation = (config.data?.sandboxAllocation ?? null) as Selection;

  const handleSelect = async (selection: Selection) => {
    setPending(selection);
    setFailure(current => (current?.selection === selection ? current : null));
    try {
      await save.mutateAsync({ sandboxAllocation: selection });
      popOnce();
    } catch (error) {
      setFailure({ error, selection });
    } finally {
      setPending(undefined);
    }
  };

  if (configFailure) {
    return (
      <ReviewerErrorScreen
        title={t('cloudAgent.compute.title')}
        subtitle={scopeTitle}
        variant={configFailure.variant}
        onRetry={() => {
          configFailure.onRetry();
        }}
        isRetrying={configFailure.isRetrying}
      />
    );
  }

  const editorFailure: ComputeEditorFailure | null =
    failure !== null && report !== null
      ? {
          message: report.message,
          action: billingAction,
          retryable: report.retryable,
          retrying: pending !== undefined && pending === failure.selection,
          onRetry: () => {
            void handleSelect(failure.selection);
          },
        }
      : null;

  const loading = configBody.body.status === 'loading' || computeBody.body.status === 'loading';
  let body: ReactNode = null;
  if (loading) {
    body = <ComputeEditorSkeleton />;
  } else if (computeFailure && savedAllocation === null) {
    body = (
      <QueryError
        variant={computeFailure.variant}
        onRetry={() => {
          computeFailure.onRetry();
        }}
        isRetrying={computeFailure.isRetrying}
        placement="top"
      />
    );
  } else {
    body = (
      <>
        {computeFailure && (
          <QueryError
            variant={computeFailure.variant}
            onRetry={() => {
              computeFailure.onRetry();
            }}
            isRetrying={computeFailure.isRetrying}
            placement="top"
            compact
          />
        )}
        <ComputeEditor
          choices={reviewComputeChoicesForSaved(
            computeFailure ? undefined : compute.capabilities,
            savedAllocation
          )}
          savedAllocation={savedAllocation}
          selected={savedAllocation}
          pending={pending}
          disabled={!canEdit}
          failure={editorFailure}
          onSelect={selection => {
            void handleSelect(selection);
          }}
        />
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('cloudAgent.compute.title')} subtitle={scopeTitle} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        {body}
      </TabScreenScrollView>
    </View>
  );
}
