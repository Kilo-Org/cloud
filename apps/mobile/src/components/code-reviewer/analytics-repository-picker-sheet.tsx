import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View, type ViewStyle } from 'react-native';

import { clearComposerInput } from '@/components/agents/composer-input-clear';
import { EmptyState } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { SearchX } from '@/components/ui/icons';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { SearchField } from '@/components/ui/search-field';
import { Sheet } from '@/components/ui/sheet';
import { CONTROL_TO_STATE_GAP_CLASS, SCREEN_GUTTER_DP } from '@/lib/layout';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { filterRepoPickerOptions } from '@/lib/repo-picker-filter';

/** A single-line row estimate, including the group hairline. */
const REPOSITORY_ROW_HEIGHT = 56;
const REPOSITORY_LIST_MAX_HEIGHT = 384;

type RepositoryFilterRow = {
  readonly key: string;
  readonly label: string;
  readonly repository: string | undefined;
  readonly accessibleName?: string;
};

function repositoryListStyle(rowCount: number): ViewStyle {
  return {
    height: Math.min(REPOSITORY_LIST_MAX_HEIGHT, rowCount * REPOSITORY_ROW_HEIGHT),
    flex: 0,
    marginHorizontal: SCREEN_GUTTER_DP,
  };
}

/**
 * The repository filter sheet for Code Review analytics: a content-sized native
 * sheet with a pinned search field, an always-available All repositories row,
 * and one ChoiceRow per matching repository. Selection closes the sheet through
 * `onSelect` and `onClose`; the query clears once the dismissal ends.
 */
export function AnalyticsRepositoryPickerSheet({
  visible,
  repositoryOptions,
  selected,
  onSelect,
  onClose,
}: Readonly<{
  visible: boolean;
  repositoryOptions: readonly string[];
  selected: string | undefined;
  onSelect: (repository: string | undefined) => void;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const searchInputRef = useRef<TextInput>(null);
  const listRef = useRef<FlashListRef<RepositoryFilterRow>>(null);
  const rows = useMemo<RepositoryFilterRow[]>(
    () =>
      filterRepoPickerOptions({
        repositories: repositoryOptions.map(fullName => ({ fullName })),
        search,
      }).map(repo => ({
        key: repo.fullName,
        label: repo.fullName,
        repository: repo.fullName,
        accessibleName: t('agentChat.repoPicker.accessibility', { label: repo.fullName }),
      })),
    [repositoryOptions, search, t]
  );

  const select = useCallback(
    (repository: string | undefined) => {
      dismissSearchPickerKeyboard();
      onSelect(repository);
      onClose();
    },
    [onClose, onSelect]
  );

  const keyExtractor = useCallback(
    (item: RepositoryFilterRow | undefined, index: number) => item?.key ?? String(index),
    []
  );

  const renderItem = useCallback(
    ({ item, index }: { item: RepositoryFilterRow | undefined; index: number }) => {
      if (item === undefined) {
        return null;
      }
      return (
        <RowGroupItem
          position={rowGroupPosition({
            first: index === 0,
            last: index === rows.length - 1,
          })}
        >
          <ChoiceRow
            label={item.label}
            accessibleName={item.accessibleName}
            selected={selected === item.repository}
            onPress={() => {
              select(item.repository);
            }}
          />
        </RowGroupItem>
      );
    },
    [rows.length, select, selected]
  );

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dismissGestures={false}
      onDismiss={() => {
        setSearch('');
        clearComposerInput(searchInputRef.current);
      }}
    >
      <SheetHeader
        title={t('common.repository')}
        onDone={onClose}
        variant="close"
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <View className="gap-6 pt-3 pb-6">
        <SearchField
          className="mx-4"
          inputRef={searchInputRef}
          accessibilityLabel={t('agentChat.repoPicker.searchLabel')}
          placeholder={t('agentChat.repoPicker.searchPlaceholder')}
          hasText={search !== ''}
          onChangeText={text => {
            setSearch(text);
            listRef.current?.scrollToOffset({ offset: 0, animated: false });
          }}
        />
        <View className="gap-3">
          <RowGroupItem position="only" className="mx-4">
            <ChoiceRow
              label={t('common.allRepositories')}
              selected={selected === undefined}
              onPress={() => {
                select(undefined);
              }}
            />
          </RowGroupItem>
          {rows.length === 0 ? (
            <EmptyState
              placement="top"
              compact
              inset="gutter"
              className={CONTROL_TO_STATE_GAP_CLASS}
              icon={SearchX}
              title={t('agentChat.repoPicker.noMatches')}
              description={t('agents.sessionList.tryDifferentSearch')}
            />
          ) : (
            <FlashList<RepositoryFilterRow>
              ref={listRef}
              nestedScrollEnabled
              style={repositoryListStyle(rows.length)}
              data={rows}
              keyExtractor={keyExtractor}
              renderItem={renderItem}
              showsVerticalScrollIndicator={false}
              maintainVisibleContentPosition={{ disabled: true }}
              {...SEARCHABLE_PICKER_LIST_PROPS}
            />
          )}
        </View>
      </View>
    </Sheet>
  );
}
