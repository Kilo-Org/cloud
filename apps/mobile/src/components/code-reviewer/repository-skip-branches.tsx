import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, type TextInput, View } from 'react-native';

import { type OverridableRepository } from '@/components/code-reviewer/repository-model-overrides';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import {
  LINE_ACTION_BOX_CLASS,
  LINE_ACTION_HIT_SLOP,
  ROW_TARGET_CLASS,
} from '@/lib/a11y/tap-target';
import {
  decideBranchExclusionAdd,
  excludedBranchIssueKey,
  MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  removeExcludedBranch,
  repositoryExcludedBranches,
} from '@/lib/code-reviewer-skip-branches';
import { formatList } from '@/lib/format';
import { cn } from '@/lib/utils';

export function RepositorySkipBranches({
  repositories,
  entries,
  disabled,
  onSet,
  initialOpenRepositoryId,
}: Readonly<{
  repositories: readonly OverridableRepository[];
  entries: readonly RepositoryExcludedBaseBranchesInput[];
  disabled: boolean;
  onSet: (repository: OverridableRepository, branches: string[]) => void;
  initialOpenRepositoryId?: number | string;
}>) {
  const { t, i18n } = useTranslation();
  const [editingId, setEditingId] = useState<number | string | null>(
    initialOpenRepositoryId ?? null
  );
  const [inputError, setInputError] = useState<string | null>(null);
  const inputRef = useRef<TextInput>(null);
  const draftRef = useRef('');
  const editing = repositories.find(repository => repository.id === editingId) ?? null;
  const editingBranches = editing === null ? [] : repositoryExcludedBranches(entries, editing.id);

  if (repositories.length === 0) {
    return null;
  }

  const closeSheet = () => {
    setEditingId(null);
    setInputError(null);
    draftRef.current = '';
  };

  const openSheet = (repository: OverridableRepository) => {
    setInputError(null);
    draftRef.current = '';
    setEditingId(repository.id);
  };

  const handleAdd = () => {
    if (editing === null) {
      return;
    }
    const outcome = decideBranchExclusionAdd(
      editingBranches,
      draftRef.current,
      MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY
    );
    switch (outcome.status) {
      case 'added': {
        onSet(editing, outcome.values);
        draftRef.current = '';
        inputRef.current?.clear();
        setInputError(null);
        break;
      }
      case 'duplicate': {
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

  return (
    <>
      <Section label={t('codeReviewer.repoSkipBranches.title')} className="mt-6">
        <Text variant="muted" className="text-xs">
          {t('codeReviewer.repoSkipBranches.description')}
        </Text>
        <RowGroup>
          {repositories.map(repository => {
            const branches = repositoryExcludedBranches(entries, repository.id);
            const subtitle =
              branches.length > 0
                ? formatList(branches, i18n.language)
                : t('codeReviewer.overview.notSet');
            return (
              <View key={String(repository.id)} className="flex-row items-center gap-3 px-4 py-3">
                <Pressable
                  className={cn(
                    ROW_TARGET_CLASS,
                    'min-w-0 flex-1 justify-center active:opacity-70',
                    disabled && 'opacity-60'
                  )}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityLabel={t('codeReviewer.repoSkipBranches.editLabel', {
                    repository: repository.fullName,
                  })}
                  accessibilityState={{ disabled }}
                  onPress={() => {
                    openSheet(repository);
                  }}
                >
                  <Text className="text-sm font-medium" numberOfLines={1}>
                    {repository.fullName}
                  </Text>
                  <Text variant="muted" className="mt-0.5 text-xs" numberOfLines={1}>
                    {subtitle}
                  </Text>
                </Pressable>
                {branches.length > 0 ? (
                  <Pressable
                    className={cn(LINE_ACTION_BOX_CLASS, 'justify-center px-2 active:opacity-70')}
                    hitSlop={LINE_ACTION_HIT_SLOP}
                    disabled={disabled}
                    accessibilityRole="button"
                    accessibilityLabel={t('codeReviewer.repoSkipBranches.resetLabel', {
                      repository: repository.fullName,
                    })}
                    accessibilityState={{ disabled }}
                    onPress={() => {
                      onSet(repository, []);
                    }}
                  >
                    <Text variant="muted" className="text-xs underline">
                      {t('securityAgent.filter.reset')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </RowGroup>
      </Section>

      <Sheet visible={editing !== null} onClose={closeSheet}>
        {editing === null ? null : (
          <>
            <SheetHeader
              title={t('codeReviewer.repoSkipBranches.sheetTitle', {
                repository: editing.fullName,
              })}
              onDone={closeSheet}
              topInset="never"
              underHandle
              surfaceClassName="bg-card"
            />
            <View className="gap-3 px-4 pb-4">
              <ScrollView className="max-h-56" keyboardShouldPersistTaps="handled">
                {editingBranches.length === 0 ? (
                  <Text variant="muted" className="text-xs">
                    {t('codeReviewer.repoSkipBranches.empty')}
                  </Text>
                ) : (
                  <RowGroup>
                    {editingBranches.map(branch => (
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
                          disabled={disabled}
                          accessibilityRole="button"
                          accessibilityLabel={t('codeReviewer.skipBranches.removeLabel', {
                            branch,
                          })}
                          accessibilityState={{ disabled }}
                          onPress={() => {
                            onSet(editing, removeExcludedBranch(editingBranches, branch));
                          }}
                        >
                          <Text variant="muted" className="text-xs underline">
                            {t('common.remove')}
                          </Text>
                        </Pressable>
                      </View>
                    ))}
                  </RowGroup>
                )}
              </ScrollView>
              <FormField
                ref={inputRef}
                label={t('codeReviewer.skipBranches.addLabel')}
                placeholder={t('codeReviewer.skipBranches.placeholder')}
                defaultValue=""
                disabled={disabled}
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
              <Button disabled={disabled} onPress={handleAdd}>
                <Text>{t('codeReviewer.skipBranches.add')}</Text>
              </Button>
            </View>
          </>
        )}
      </Sheet>
    </>
  );
}
