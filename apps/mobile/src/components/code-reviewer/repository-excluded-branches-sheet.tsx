import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { ExcludedBranchesEditor } from '@/components/code-reviewer/excluded-branches-editor';
import { SheetHeader } from '@/components/sheet-header';
import { GitBranch } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { type RepositoryExclusionTarget } from '@/lib/code-reviewer-excluded-branches';
import { formatNumber } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

function repositoryKey(repositoryId: number | string): string {
  return JSON.stringify(repositoryId);
}

/**
 * The per-repository skipped base branch entries shown on the repositories
 * screen. A saved entry stays listed even when its repository is not in the
 * screen's current selection, so it can always be edited or removed.
 */
export function RepositoryExcludedBranches({
  repositories,
  entries,
  disabled,
  onOpen,
}: Readonly<{
  repositories: readonly RepositoryExclusionTarget[];
  entries: readonly RepositoryExcludedBaseBranchesInput[];
  disabled: boolean;
  onOpen: (repository: RepositoryExclusionTarget) => void;
}>) {
  const { t, i18n } = useTranslation();

  if (repositories.length === 0) {
    return null;
  }

  const entriesById = new Map<number | string, RepositoryExcludedBaseBranchesInput>();
  for (const entry of entries) {
    if (!entriesById.has(entry.repositoryId)) {
      entriesById.set(entry.repositoryId, entry);
    }
  }

  return (
    <Section label={t('codeReviewer.excludedBranches.repoTitle')} className="mt-6">
      <Text variant="muted" className="text-xs">
        {t('codeReviewer.excludedBranches.repoDescription')}
      </Text>
      <RowGroup leadingTile>
        {repositories.map(repository => {
          const entry = entriesById.get(repository.id);
          const branchCount = entry?.branches.length ?? 0;
          const subtitle =
            branchCount > 0
              ? t('codeReviewer.excludedBranches.count', {
                  count: branchCount,
                  displayCount: formatNumber(branchCount, i18n.language),
                })
              : t('codeReviewer.overview.notSet');
          return (
            <RowFrame
              key={repositoryKey(repository.id)}
              icon={GitBranch}
              title={repository.fullName}
              subtitle={{ text: subtitle, numberOfLines: 1 }}
              trailing={{ kind: 'chevron' }}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={repository.fullName}
              accessibilityHint={t('codeReviewer.excludedBranches.repoRowHint', {
                repository: repository.fullName,
              })}
              onPress={() => {
                onOpen(repository);
              }}
            />
          );
        })}
      </RowGroup>
    </Section>
  );
}

/**
 * Full-window sheet for adding and removing additional skipped base branches
 * on one repository. Global skips still apply; this list adds to them.
 */
export function RepositoryExcludedBranchesSheet({
  visible,
  repository,
  branches,
  repositoryEntryCount,
  disabled = false,
  onAdd,
  onRemove,
  onClose,
}: Readonly<{
  visible: boolean;
  repository: RepositoryExclusionTarget;
  branches: readonly string[];
  repositoryEntryCount: number;
  disabled?: boolean;
  onAdd: (branch: string) => void;
  onRemove: (branch: string) => void;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();

  return (
    <SessionPageSheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={t('codeReviewer.excludedBranches.title')}
        eyebrow={repository.fullName}
        onDone={onClose}
        variant="close"
        topInset="ios-page-sheet"
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <ExcludedBranchesEditor
          scope="repository"
          branches={branches}
          disabled={disabled}
          repositoryEntryCount={repositoryEntryCount}
          onAdd={onAdd}
          onRemove={onRemove}
        />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
