import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { BranchExclusionsEditor } from '@/components/code-reviewer/branch-exclusions-editor';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { QueryError, type QueryErrorVariant } from '@/components/query-error';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { TabScreenScrollView } from '@/components/tab-screen';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  useReviewConfig,
  useReviewConfigCacheReader,
  useSaveReviewConfig,
} from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';

/**
 * The presentational owner-wide Skip branches screen. Shared with the dev
 * fixture so the design gate renders the exact loading, empty, error and happy
 * states without a backend.
 */
export function SkipBranchesScreenView({
  branches = [],
  loading = false,
  failure = null,
  disabled = false,
  repositoryEntryCount = 0,
  onAdd,
  onRemove,
  onBack,
}: Readonly<{
  branches?: readonly string[];
  loading?: boolean;
  failure?: {
    variant: QueryErrorVariant;
    onRetry: () => void;
    isRetrying: boolean;
  } | null;
  disabled?: boolean;
  repositoryEntryCount?: number;
  onAdd?: (branch: string) => void;
  onRemove?: (branch: string) => void;
  onBack?: () => void;
}>) {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.skipBranches.title')} onBack={onBack} />
      {failure !== null ? (
        <QueryError
          variant={failure.variant}
          onRetry={() => {
            failure.onRetry();
          }}
          isRetrying={failure.isRetrying}
        />
      ) : (
        <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
          {loading ? (
            <View className="gap-6">
              <Skeleton className="h-4 w-full rounded-md bg-muted-soft" />
              <Skeleton className="h-11 w-full rounded-md bg-muted-soft" />
              <Skeleton className="h-28 w-full rounded-md bg-muted-soft" />
            </View>
          ) : (
            <>
              <Text variant="muted">{t('codeReviewer.skipBranches.description')}</Text>
              <BranchExclusionsEditor
                branches={branches}
                scope="global"
                label={t('codeReviewer.skipBranches.label')}
                repositoryEntryCount={repositoryEntryCount}
                disabled={disabled}
                onAdd={branch => {
                  onAdd?.(branch);
                }}
                onRemove={branch => {
                  onRemove?.(branch);
                }}
              />
              <Text variant="caption">{t('codeReviewer.skipBranches.checkWarning')}</Text>
            </>
          )}
        </TabScreenScrollView>
      )}
    </View>
  );
}

export function SkipBranchesScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const { data } = config;
  const failure = queryBodyFailure(configBody, config.isFetching);
  const save = useSaveReviewConfig(scope, platform);
  const readConfig = useReviewConfigCacheReader(scope, platform);

  const addBranch = (branch: string) => {
    const current = readConfig()?.excludedBaseBranches ?? [];
    save.mutate({ excludedBaseBranches: [...current, branch] });
  };
  const removeBranch = (branch: string) => {
    const current = readConfig()?.excludedBaseBranches ?? [];
    save.mutate({ excludedBaseBranches: current.filter(item => item !== branch) });
  };

  return (
    <SkipBranchesScreenView
      branches={data?.excludedBaseBranches ?? []}
      loading={configBody.body.status === 'loading'}
      failure={failure}
      disabled={save.isPending}
      repositoryEntryCount={data?.repositoryExcludedBaseBranches.length ?? 0}
      onAdd={addBranch}
      onRemove={removeBranch}
    />
  );
}
