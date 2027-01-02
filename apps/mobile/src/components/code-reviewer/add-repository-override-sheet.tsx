import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View, type ViewStyle } from 'react-native';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { SearchField } from '@/components/ui/search-field';
import { Text } from '@/components/ui/text';
import {
  addableRepositoryOptions,
  type OverridableRepository,
  repositoryIdKey,
} from '@/lib/code-reviewer-repo-models';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { filterRepoPickerOptions } from '@/lib/repo-picker-filter';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';

const LIST_STYLE = { flex: 1 } satisfies ViewStyle;

/**
 * Native full-window picker for adding a per-repository override. It offers
 * only provider repositories that are not already listed, filters case- and
 * diacritic-insensitively, and closes the search keyboard when a repository is
 * picked.
 */
export function AddRepositoryOverrideSheet({
  visible,
  repositories,
  excludedIds,
  disabled = false,
  onSelect,
  onClose,
}: Readonly<{
  visible: boolean;
  repositories: readonly OverridableRepository[];
  excludedIds: readonly (number | string)[];
  disabled?: boolean;
  onSelect: (repository: OverridableRepository) => void;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const bottomClearance = useDetailScreenBottomPadding();
  const [search, setSearch] = useState('');
  // The field stays urgent; the filtered list trails behind so a typing burst
  // on a large provider list does not reconcile on every key.
  const deferredSearch = useDeferredValue(search);
  const searchInputRef = useRef<TextInput>(null);
  const listRef = useRef<FlashListRef<OverridableRepository>>(null);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setSearch('');
    searchInputRef.current?.clear();
  }, [visible]);

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [deferredSearch]);

  const addable = useMemo(
    () => addableRepositoryOptions(repositories, excludedIds),
    [repositories, excludedIds]
  );
  const filtered = useMemo(
    () => filterRepoPickerOptions({ repositories: addable, search: deferredSearch }),
    [addable, deferredSearch]
  );

  const hasSearch = deferredSearch.trim() !== '';
  let emptyTitle = '';
  let emptyDescription = '';
  if (hasSearch) {
    emptyTitle = t('agentChat.repoPicker.noMatches');
    emptyDescription = t('agents.sessionList.tryDifferentSearch');
  } else if (addable.length === 0 && repositories.length > 0) {
    emptyTitle = t('codeReviewer.repoModels.allRepositoriesAdded');
    emptyDescription = t('codeReviewer.repoModels.allRepositoriesAddedDescription');
  } else {
    emptyTitle = t('agentChat.repoPicker.noRepositories');
    emptyDescription = t('agentChat.repoPicker.noRepositoriesDescription');
  }

  const handleSelect = (repository: OverridableRepository) => {
    if (disabled) {
      return;
    }
    dismissSearchPickerKeyboard();
    onSelect(repository);
    onClose();
  };

  return (
    <SessionPageSheet visible={visible} onClose={onClose} dismissible>
      <SheetHeader
        title={t('codeReviewer.repoModels.addTitle')}
        variant="close"
        onDone={onClose}
        doneLabel={t('common.close')}
        topInset="ios-page-sheet"
      />
      <View className="px-4 py-3">
        <SearchField
          inputRef={searchInputRef}
          accessibilityLabel={t('agentChat.repoPicker.searchLabel')}
          placeholder={t('agentChat.repoPicker.searchPlaceholder')}
          hasText={search.length > 0}
          editable={!disabled}
          onChangeText={setSearch}
        />
      </View>
      {filtered.length === 0 ? (
        <View className="gap-1 px-4 pt-6">
          <Text className="text-center text-sm font-medium">{emptyTitle}</Text>
          <Text variant="muted" className="text-center text-xs">
            {emptyDescription}
          </Text>
        </View>
      ) : (
        <FlashList<OverridableRepository>
          ref={listRef}
          style={LIST_STYLE}
          nestedScrollEnabled
          maintainVisibleContentPosition={{ disabled: true }}
          data={filtered}
          keyExtractor={(item: OverridableRepository | undefined, index) =>
            item ? repositoryIdKey(item.id) : String(index)
          }
          contentContainerStyle={{ paddingBottom: bottomClearance }}
          {...SEARCHABLE_PICKER_LIST_PROPS}
          renderItem={({ item }: { item: OverridableRepository | undefined }) =>
            item ? (
              <ChoiceRow
                className="border-b-[0.5px] border-hair-soft"
                accessibleName={item.fullName}
                selected={false}
                disabled={disabled}
                onPress={() => {
                  handleSelect(item);
                }}
              >
                <View className="min-w-0 flex-1">
                  <Text className="text-sm font-medium" numberOfLines={1} ellipsizeMode="middle">
                    {item.fullName}
                  </Text>
                </View>
              </ChoiceRow>
            ) : null
          }
        />
      )}
    </SessionPageSheet>
  );
}
