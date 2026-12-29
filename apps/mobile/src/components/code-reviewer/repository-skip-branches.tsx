import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { type OverridableRepository } from '@/components/code-reviewer/repository-model-overrides';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import {
  LINE_ACTION_BOX_CLASS,
  LINE_ACTION_HIT_SLOP,
  ROW_TARGET_CLASS,
} from '@/lib/a11y/tap-target';
import { branchesForRepository } from '@/lib/code-reviewer-branch-exclusions';
import { formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Per-repository skip branches on the Repositories screen. Every selected
 * repository gets a row showing its configured branch count; opening a row
 * presents the sheet that edits its branches, and a configured repository
 * carries a sibling Clear action.
 */
export function RepositorySkipBranches({
  repositories,
  entries,
  disabled,
  onOpen,
  onClear,
}: Readonly<{
  repositories: readonly OverridableRepository[];
  entries: readonly RepositoryExcludedBaseBranchesInput[];
  disabled: boolean;
  onOpen: (repository: OverridableRepository) => void;
  onClear: (repository: OverridableRepository) => void;
}>) {
  const { t, i18n } = useTranslation();

  if (repositories.length === 0) {
    return null;
  }

  return (
    <Section label={t('codeReviewer.skipBranches.title')} className="mt-6">
      <Text variant="caption">{t('codeReviewer.skipBranches.repositorySectionDescription')}</Text>
      <RowGroup>
        {repositories.map(repo => {
          const count = branchesForRepository(entries, repo.id).length;
          const subtitle =
            count > 0
              ? t('codeReviewer.skipBranches.count', {
                  count,
                  displayCount: formatNumber(count, i18n.language),
                })
              : t('codeReviewer.overview.notSet');
          return (
            <View key={String(repo.id)} className="flex-row items-center gap-3 px-4 py-3">
              <Pressable
                className={cn(
                  ROW_TARGET_CLASS,
                  'min-w-0 flex-1 justify-center active:opacity-70',
                  disabled && 'opacity-60'
                )}
                disabled={disabled}
                accessibilityRole="button"
                accessibilityLabel={repo.fullName}
                accessibilityHint={t('codeReviewer.skipBranches.repositoryOpenHint')}
                accessibilityState={{ disabled }}
                onPress={() => {
                  onOpen(repo);
                }}
              >
                <Text className="text-sm font-medium" numberOfLines={1}>
                  {repo.fullName}
                </Text>
                <Text variant="muted" className="mt-0.5 text-xs" numberOfLines={1}>
                  {subtitle}
                </Text>
              </Pressable>
              {count > 0 ? (
                <Pressable
                  className={cn(LINE_ACTION_BOX_CLASS, 'justify-center px-2 active:opacity-70')}
                  hitSlop={LINE_ACTION_HIT_SLOP}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityLabel={t('codeReviewer.skipBranches.repositoryClearLabel', {
                    repository: repo.fullName,
                  })}
                  accessibilityState={{ disabled }}
                  onPress={() => {
                    onClear(repo);
                  }}
                >
                  <Text variant="muted" className="text-xs underline">
                    {t('common.remove')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </RowGroup>
    </Section>
  );
}
