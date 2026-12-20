import { type ReactNode, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, type TextInput, View } from 'react-native';

import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { GitBranch } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { LINE_ACTION_BOX_CLASS, LINE_ACTION_HIT_SLOP } from '@/lib/a11y/tap-target';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import {
  decideBranchExclusionAdd,
  excludedBranchIssueKey,
  MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH,
  MAX_EXCLUDED_BASE_BRANCHES,
  removeExcludedBranch,
} from '@/lib/code-reviewer-skip-branches';
import { useReviewConfig, useSaveReviewConfig } from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

export function SkipBranchesScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const { t } = useTranslation();
  const config = useReviewConfig(scope, platform);
  const save = useSaveReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const failure = queryBodyFailure(configBody, config.isFetching);
  const inputRef = useRef<TextInput>(null);
  const draftRef = useRef('');
  const [inputError, setInputError] = useState<string | null>(null);
  const title = t('codeReviewer.skipBranches.title');

  const branches = config.data?.excludedBaseBranches ?? [];
  const loading = configBody.body.status === 'loading';

  const handleAdd = () => {
    const outcome = decideBranchExclusionAdd(
      branches,
      draftRef.current,
      MAX_EXCLUDED_BASE_BRANCHES
    );
    switch (outcome.status) {
      case 'added': {
        save.mutate({ excludedBaseBranches: outcome.values });
        draftRef.current = '';
        inputRef.current?.clear();
        setInputError(null);
        break;
      }
      case 'duplicate': {
        // A duplicate is a no-op: the list is unchanged and no save is sent.
        return;
      }
      case 'invalid': {
        setInputError(
          t(excludedBranchIssueKey(outcome.reason), {
            max: MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH,
          })
        );
        break;
      }
      case 'limit': {
        setInputError(t('codeReviewer.skipBranches.limitReached', { max: outcome.max }));
        break;
      }
      default: {
        break;
      }
    }
  };

  const remove = (branch: string) => {
    save.mutate({ excludedBaseBranches: removeExcludedBranch(branches, branch) });
  };

  let body: ReactNode = null;
  if (loading) {
    body = (
      <RowGroup>
        {[0, 1, 2].map(index => (
          <View key={index} className="px-4 py-3">
            <Skeleton className="h-4 w-40" />
          </View>
        ))}
      </RowGroup>
    );
  } else if (failure !== null) {
    body = (
      <QueryError
        variant={failure.variant}
        placement="top"
        onRetry={() => {
          failure.onRetry();
        }}
        isRetrying={failure.isRetrying}
      />
    );
  } else {
    body = (
      <>
        {branches.length === 0 ? (
          <EmptyState
            placement="top"
            icon={GitBranch}
            title={t('codeReviewer.skipBranches.emptyTitle')}
            description={t('codeReviewer.skipBranches.emptyDescription')}
          />
        ) : (
          <Section label={t('codeReviewer.skipBranches.listLabel')}>
            <RowGroup>
              {branches.map(branch => (
                <View key={branch} className="flex-row items-center gap-3 px-4 py-3">
                  <Text className="min-w-0 flex-1 text-sm font-medium" numberOfLines={1}>
                    {branch}
                  </Text>
                  <Pressable
                    className={cn(
                      LINE_ACTION_BOX_CLASS,
                      'min-w-14 justify-center px-2 active:opacity-70'
                    )}
                    hitSlop={LINE_ACTION_HIT_SLOP}
                    disabled={save.isPending}
                    accessibilityRole="button"
                    accessibilityLabel={t('codeReviewer.skipBranches.removeLabel', { branch })}
                    accessibilityState={{ disabled: save.isPending }}
                    onPress={() => {
                      remove(branch);
                    }}
                  >
                    <Text variant="muted" className="text-xs underline">
                      {t('common.remove')}
                    </Text>
                  </Pressable>
                </View>
              ))}
            </RowGroup>
          </Section>
        )}

        <View className="gap-3">
          <Text variant="muted" className="text-xs">
            {t('codeReviewer.skipBranches.description')}
          </Text>
          <FormField
            ref={inputRef}
            label={t('codeReviewer.skipBranches.addLabel')}
            placeholder={t('codeReviewer.skipBranches.placeholder')}
            defaultValue=""
            disabled={save.isPending}
            autoCapitalize="none"
            autoCorrect={false}
            error={inputError ?? undefined}
            onChangeText={value => {
              draftRef.current = value;
              if (inputError !== null) {
                setInputError(null);
              }
            }}
          />
          <Button disabled={save.isPending} loading={save.isPending} onPress={handleAdd}>
            <Text>{t('codeReviewer.skipBranches.add')}</Text>
          </Button>
        </View>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={title} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        {body}
      </TabScreenScrollView>
    </View>
  );
}
