import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { BranchExclusionsEditor } from '@/components/code-reviewer/branch-exclusions-editor';
import { type OverridableRepository } from '@/components/code-reviewer/repository-model-overrides';
import { SheetHeader } from '@/components/sheet-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

/**
 * The native per-repository Skip branches sheet. Adds and removes persist
 * immediately through the repository's config patch, adding to the owner-wide
 * skip list rather than replacing it.
 */
export function RepositorySkipBranchesSheet({
  visible,
  repository,
  branches,
  repositoryEntryCount,
  disabled,
  onAddBranch,
  onRemoveBranch,
  onClose,
}: Readonly<{
  visible: boolean;
  repository: OverridableRepository;
  branches: readonly string[];
  repositoryEntryCount: number;
  disabled: boolean;
  onAddBranch: (branch: string) => void;
  onRemoveBranch: (branch: string) => void;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();

  return (
    <SessionPageSheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={t('codeReviewer.skipBranches.title')}
        eyebrow={repository.fullName}
        variant="close"
        topInset="ios-page-sheet"
        onDone={onClose}
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <BranchExclusionsEditor
          branches={branches}
          scope="repository"
          label={t('codeReviewer.skipBranches.repositoryEditorLabel')}
          description={t('codeReviewer.skipBranches.repositorySheetDescription')}
          repositoryEntryCount={repositoryEntryCount}
          createsRepositoryEntry={branches.length === 0}
          disabled={disabled}
          onAdd={onAddBranch}
          onRemove={onRemoveBranch}
        />
        <View style={{ height: insets.bottom }} className="bg-background" />
      </ScrollView>
    </SessionPageSheet>
  );
}
