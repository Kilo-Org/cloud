import { type Href } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ExcludedBranchesEditor,
  ExcludedBranchesSkeleton,
} from '@/components/code-reviewer/excluded-branches-editor';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { MAX_EXCLUDED_BASE_BRANCHES } from '@/lib/code-reviewer-excluded-branches';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  useReviewConfig,
  useReviewConfigCacheReader,
  useReviewerPermission,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

export default function ExcludedBranchesRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ExcludedBranchesScreen scope={params.scope} platform={params.platform} />;
}

function ExcludedBranchesScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const { data } = config;
  const failure = queryBodyFailure(configBody, config.isFetching);
  const save = useSaveReviewConfig(scope, platform);
  const readConfig = useReviewConfigCacheReader(scope, platform);
  const permission = useReviewerPermission(scope);
  const { t } = useTranslation();
  // The edit layout redirects a settled read-only viewer back to the overview;
  // until the role resolves the server still authorizes the save, so the body
  // stays usable instead of flashing disabled.
  const canEdit = permission.status !== 'ready' || permission.canEdit;

  const handleAdd = (branch: string) => {
    // Read the cache at call time, not the render-time snapshot above, so
    // consecutive adds build on the latest committed list.
    const current = readConfig()?.excludedBaseBranches ?? data?.excludedBaseBranches ?? [];
    if (current.includes(branch) || current.length >= MAX_EXCLUDED_BASE_BRANCHES) {
      return;
    }
    save.mutate({ excludedBaseBranches: [...current, branch] });
  };

  const handleRemove = (branch: string) => {
    const current = readConfig()?.excludedBaseBranches ?? data?.excludedBaseBranches ?? [];
    save.mutate({ excludedBaseBranches: current.filter(item => item !== branch) });
  };

  let content: ReactNode = null;
  if (configBody.body.status === 'loading') {
    content = <ExcludedBranchesSkeleton />;
  } else if (configBody.body.status === 'ready' && data != null) {
    content = (
      <ExcludedBranchesEditor
        branches={data.excludedBaseBranches}
        disabled={!canEdit}
        onAdd={handleAdd}
        onRemove={handleRemove}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.excludedBranches.title')} />
      {failure ? (
        <QueryError
          variant={failure.variant}
          onRetry={() => {
            failure.onRetry();
          }}
          isRetrying={failure.isRetrying}
        />
      ) : (
        <TabScreenScrollView
          automaticallyAdjustKeyboardInsets
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
        >
          {content}
        </TabScreenScrollView>
      )}
    </View>
  );
}
