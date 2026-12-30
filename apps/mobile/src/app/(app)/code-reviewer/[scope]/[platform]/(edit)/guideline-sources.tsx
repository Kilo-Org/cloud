import { type Href } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  GuidelineSourcesEditor,
  GuidelineSourcesSkeleton,
} from '@/components/code-reviewer/guideline-sources-editor';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { MAX_GUIDELINE_SOURCE_REPOSITORIES } from '@/lib/code-reviewer-guideline-sources';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  useReviewConfig,
  useReviewConfigCacheReader,
  useReviewerPermission,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

export default function GuidelineSourcesRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  if (params.platform !== 'github') {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <GuidelineSourcesScreen scope={params.scope} platform={params.platform} />;
}

function GuidelineSourcesScreen({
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

  const handleAdd = (source: string) => {
    // Read the cache at call time, not the render-time snapshot above, so
    // consecutive adds build on the latest committed list.
    const current =
      readConfig()?.reviewGuidelineSourceRepositories ??
      data?.reviewGuidelineSourceRepositories ??
      [];
    if (current.includes(source) || current.length >= MAX_GUIDELINE_SOURCE_REPOSITORIES) {
      return;
    }
    save.mutate({ reviewGuidelineSourceRepositories: [...current, source] });
  };

  const handleRemove = (source: string) => {
    const current =
      readConfig()?.reviewGuidelineSourceRepositories ??
      data?.reviewGuidelineSourceRepositories ??
      [];
    save.mutate({
      reviewGuidelineSourceRepositories: current.filter(item => item !== source),
    });
  };

  let content: ReactNode = null;
  if (configBody.body.status === 'loading') {
    content = <GuidelineSourcesSkeleton />;
  } else if (configBody.body.status === 'ready' && data != null) {
    // Older cached read payloads may predate this field.
    const sources = (data.reviewGuidelineSourceRepositories as readonly string[] | undefined) ?? [];
    content = (
      <GuidelineSourcesEditor
        sources={sources}
        disabled={!canEdit}
        onAdd={handleAdd}
        onRemove={handleRemove}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.guidelineSources.title')} />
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
