import { FlashList } from '@shopify/flash-list';
import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { useDeferredValue, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { ExcludedBranchesEditor } from '@/components/code-reviewer/excluded-branches-editor';
import { RepositorySearchField } from '@/components/code-reviewer/repository-search-field';
import { EmptyState } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { GitBranch, SearchX } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { type RepositoryExclusionTarget } from '@/lib/code-reviewer-excluded-branches';
import { formatNumber } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { filterRepoPickerOptions } from '@/lib/repo-picker-filter';

const PICKER_LIST_STYLE = { flex: 1 } satisfies ViewStyle;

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
  onPickRepository,
}: Readonly<{
  repositories: readonly RepositoryExclusionTarget[];
  entries: readonly RepositoryExcludedBaseBranchesInput[];
  disabled: boolean;
  onOpen: (repository: RepositoryExclusionTarget) => void;
  onPickRepository?: () => void;
}>) {
  const { t, i18n } = useTranslation();

  if (repositories.length === 0 && onPickRepository === undefined) {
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
        {onPickRepository !== undefined && (
          <RowFrame
            icon={GitBranch}
            title={t('codeReviewer.excludedBranches.addRepository')}
            trailing={{ kind: 'chevron' }}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={t('codeReviewer.excludedBranches.addRepository')}
            onPress={onPickRepository}
          />
        )}
      </RowGroup>
    </Section>
  );
}

/**
 * Full-window sheet for picking a repository whose skipped base branches to
 * edit. The repository list is virtualized and searchable so an all-repositories
 * snapshot of any size mounts only the rows on screen.
 */
export function RepositoryExclusionPickerSheet({
  visible,
  repositories,
  onSelect,
  onClose,
}: Readonly<{
  visible: boolean;
  repositories: readonly RepositoryExclusionTarget[];
  onSelect: (repository: RepositoryExclusionTarget) => void;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const visibleRepositories = useMemo(
    () => filterRepoPickerOptions({ repositories: [...repositories], search: deferredSearch }),
    [repositories, deferredSearch]
  );
  const searching = deferredSearch.trim() !== '';

  return (
    <SessionPageSheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={t('codeReviewer.reviewMemory.analyze.chooseRepository')}
        onDone={onClose}
        variant="close"
        topInset="ios-page-sheet"
      />
      <View className="px-4 pb-3">
        <RepositorySearchField onChangeText={setSearch} />
      </View>
      {visibleRepositories.length === 0 ? (
        <View className="flex-1 px-4">
          <EmptyState
            placement="top"
            compact
            inset="gutter"
            icon={searching ? SearchX : GitBranch}
            title={
              searching
                ? t('agentChat.repoPicker.noMatches')
                : t('agentChat.repoPicker.noRepositories')
            }
            description={
              searching
                ? t('agents.sessionList.tryDifferentSearch')
                : t('agentChat.repoPicker.noRepositoriesDescription')
            }
          />
        </View>
      ) : (
        <FlashList<RepositoryExclusionTarget>
          style={PICKER_LIST_STYLE}
          data={visibleRepositories}
          {...SEARCHABLE_PICKER_LIST_PROPS}
          keyExtractor={(repository: RepositoryExclusionTarget | undefined, index: number) =>
            repository ? repositoryKey(repository.id) : String(index)
          }
          renderItem={({ item }: { item: RepositoryExclusionTarget | undefined }) => {
            if (!item) {
              return null;
            }
            return (
              <RowFrame
                icon={GitBranch}
                title={item.fullName}
                trailing={{ kind: 'chevron' }}
                accessibilityRole="button"
                accessibilityLabel={item.fullName}
                onPress={() => {
                  onSelect(item);
                }}
              />
            );
          }}
        />
      )}
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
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
