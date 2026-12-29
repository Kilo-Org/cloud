import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View, type ViewStyle } from 'react-native';

import { clearComposerInput } from '@/components/agents/composer-input-clear';
import { EmptyState } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { GitBranch, SearchX } from '@/components/ui/icons';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { SearchField } from '@/components/ui/search-field';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { CONTROL_TO_STATE_GAP_CLASS, SCREEN_GUTTER_DP } from '@/lib/layout';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { filterRepoPickerOptions } from '@/lib/repo-picker-filter';

// A repository cell is a `ChoiceRow` in `RowGroupItem`: the frame's
// `min-h-[48px]`, or its `py-3` (10.5pt a side at NativeWind's 14pt rem) around
// one `text-sm` line box (17.5pt, scaling with Dynamic Type), plus the group's
// 0.5pt hairline on every cell but the last. Rows are measured from their
// layout when the estimated content fits under the cap.
const REPOSITORY_ROW_MIN_HEIGHT = 48;
const REPOSITORY_ROW_VERTICAL_PADDING = 21;
const REPOSITORY_ROW_LINE_HEIGHT = 17.5;
const REPOSITORY_ROW_SEPARATOR_HEIGHT = 0.5;
const REPOSITORY_LIST_MAX_HEIGHT = 384;
const EMPTY_ROW_HEIGHTS: ReadonlyMap<string, number> = new Map();

function repositoryRowHeight(fontScale: number): number {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return Math.max(
    REPOSITORY_ROW_MIN_HEIGHT,
    REPOSITORY_ROW_VERTICAL_PADDING + REPOSITORY_ROW_LINE_HEIGHT * scale
  );
}

function estimatedRepositoryContentHeight(count: number, fontScale: number): number {
  if (count <= 0) {
    return 0;
  }
  return count * repositoryRowHeight(fontScale) + (count - 1) * REPOSITORY_ROW_SEPARATOR_HEIGHT;
}

type RepositoryFilterRow = {
  readonly key: string;
  readonly label: string;
  readonly repository: string | undefined;
  readonly accessibleName?: string;
};

function repositoryListStyle(height: number): ViewStyle {
  return {
    height: Math.min(REPOSITORY_LIST_MAX_HEIGHT, height),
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
  const fontScale = useLiveFontScale();
  const [measuredRowHeights, setMeasuredRowHeights] =
    useState<ReadonlyMap<string, number>>(EMPTY_ROW_HEIGHTS);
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

  const handleRowLayout = useCallback((key: string, height: number) => {
    if (!Number.isFinite(height) || height <= 0) {
      return;
    }
    setMeasuredRowHeights(current => {
      const previous = current.get(key);
      if (previous !== undefined && Math.abs(previous - height) < 0.5) {
        return current;
      }
      return new Map([...current.entries(), [key, height] as const]);
    });
  }, []);

  // Rows only need measuring while the estimated content fits under the cap;
  // past that the viewport is full whatever a large font scale does.
  const needsRowMeasurement =
    estimatedRepositoryContentHeight(rows.length, fontScale) < REPOSITORY_LIST_MAX_HEIGHT;
  const repositoryListHeight = useMemo(() => {
    const estimatedHeight = estimatedRepositoryContentHeight(rows.length, fontScale);
    if (estimatedHeight >= REPOSITORY_LIST_MAX_HEIGHT) {
      return repositoryListStyle(REPOSITORY_LIST_MAX_HEIGHT);
    }
    const estimatedRowHeight = repositoryRowHeight(fontScale);
    let height = 0;
    for (const [index, row] of rows.entries()) {
      const measured = measuredRowHeights.get(row.key);
      height +=
        measured ??
        estimatedRowHeight + (index === rows.length - 1 ? 0 : REPOSITORY_ROW_SEPARATOR_HEIGHT);
    }
    return repositoryListStyle(height);
  }, [fontScale, measuredRowHeights, rows]);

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
          onLayout={
            needsRowMeasurement
              ? event => {
                  handleRowLayout(item.key, event.nativeEvent.layout.height);
                }
              : undefined
          }
        >
          <ChoiceRow
            accessibleName={item.accessibleName}
            selected={selected === item.repository}
            onPress={() => {
              select(item.repository);
            }}
          >
            <Text
              className="min-w-0 flex-1 text-sm font-medium"
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {item.label}
            </Text>
          </ChoiceRow>
        </RowGroupItem>
      );
    },
    [handleRowLayout, needsRowMeasurement, rows.length, select, selected]
  );

  const isSearching = search.trim().length > 0;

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
              icon={isSearching ? SearchX : GitBranch}
              title={
                isSearching
                  ? t('agentChat.repoPicker.noMatches')
                  : t('agentChat.repoPicker.noRepositories')
              }
              description={
                isSearching
                  ? t('agents.sessionList.tryDifferentSearch')
                  : t('agentChat.repoPicker.noRepositoriesDescription')
              }
            />
          ) : (
            <FlashList<RepositoryFilterRow>
              ref={listRef}
              nestedScrollEnabled
              style={repositoryListHeight}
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
