import { FlashList, type FlashListRef } from '@shopify/flash-list';
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { type LayoutChangeEvent, type ScrollViewProps, View, type ViewStyle } from 'react-native';

import { RepositorySearchField } from '@/components/code-reviewer/repository-search-field';
import { EmptyState } from '@/components/empty-state';
import { RepoToggleRow } from '@/components/repo-toggle-row';
import { SearchX } from '@/components/ui/icons';
import { foldForSearch } from '@/i18n/fold-for-search';
import { SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { filterRepoPickerOptions } from '@/lib/repo-picker-filter';
import { cn } from '@/lib/utils';

/** A repository as the three providers' cached snapshots describe it. */
export type RepositoryRow = {
  id: number | string;
  fullName: string;
  private?: boolean;
  foldedFullName?: string;
};

// `FlashList` takes styles, not classes: a list fills its frame, and the header
// and the rows draw the page gutter themselves.
const LIST_STYLE = { flex: 1 } satisfies ViewStyle;

function repositoryKey(repository: RepositoryRow): string {
  return String(repository.id);
}

/**
 * The rows of a reviewer repository picker: a virtualized list, so a snapshot of
 * several hundred repositories mounts only the rows on screen, with the field
 * that narrows them above them.
 *
 * The screen keeps what frames the rows (the mode choice, the all-mode summary,
 * the states that replace the body, and the sync footer) and passes it in as
 * slots; this owns only what belongs to the rows: the query, the filtered data,
 * the empty result state and the list's own scroll position.
 */
export function RepositoryRowsList({
  repositories,
  selectedIds,
  disabled,
  onToggle,
  searchable,
  header,
  headerGapClass,
  footer,
  refreshControl,
  style,
  onLayout,
}: Readonly<{
  repositories: RepositoryRow[];
  selectedIds: readonly (number | string)[];
  disabled: boolean;
  onToggle: (id: number | string) => void;
  /** The field only arrives with rows it can narrow. */
  searchable: boolean;
  header: ReactNode;
  /** The section gap the rows keep under the header. */
  headerGapClass: string;
  footer?: ReactElement;
  refreshControl?: ScrollViewProps['refreshControl'];
  /** The tab screen frame: the reserved band and the side insets. */
  style: ViewStyle;
  onLayout: (event: LayoutChangeEvent) => void;
}>) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  // The field stays urgent; the filtered rows trail behind so a typing burst on
  // a several-hundred-row snapshot does not re-filter on every key.
  const deferredSearch = useDeferredValue(search);
  // Folding a name is Unicode normalization, diacritic stripping and casing; a
  // snapshot is unchanged while the reader types, so fold each name once and
  // let search updates fold only the query.
  const foldedRepositories = useMemo(
    () =>
      repositories.map(repository => ({
        ...repository,
        foldedFullName: foldForSearch(repository.fullName),
      })),
    [repositories]
  );
  const visibleRows = useMemo(
    () => filterRepoPickerOptions({ repositories: foldedRepositories, search: deferredSearch }),
    [foldedRepositories, deferredSearch]
  );
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const listRef = useRef<FlashListRef<RepositoryRow>>(null);
  // The field exists only while the snapshot has rows to narrow, so a query
  // cannot outlive it: a mode switch unmounts the field, and the list would
  // otherwise come back filtered by text the reader can no longer see.
  useEffect(() => {
    if (!searchable) {
      setSearch('');
    }
  }, [searchable]);
  // A query change draws a shorter list under the current offset, so a deep
  // scroll would leave a blank viewport behind the rows that remain.
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [deferredSearch]);

  const renderRow = useCallback(
    ({ item, index }: { item: RepositoryRow | undefined; index: number }) => {
      // FlashList can ask for an index past the end of a shorter rows array
      // React discarded with a deferred render; the row is then undefined. The
      // model picker carries the same guard for the same reason.
      if (!item) {
        return null;
      }
      return (
        <RepoToggleRow
          repo={item}
          selected={selectedIdSet.has(item.id)}
          disabled={disabled}
          // The rows are a flat list: full-bleed, the page gutter inside the
          // row, and one hairline between them.
          className={index < visibleRows.length - 1 ? 'border-b-[0.5px] border-hair-soft' : ''}
          onPress={() => {
            onToggle(item.id);
          }}
        />
      );
    },
    [selectedIdSet, disabled, onToggle, visibleRows.length]
  );

  // A query that matches none of the snapshot's rows emptied the body; the
  // snapshot's own empty and failed states stay in the header the screen owns.
  const noMatchState =
    searchable && deferredSearch.trim() !== '' && visibleRows.length === 0 ? (
      <EmptyState
        placement="top"
        inset="gutter"
        icon={SearchX}
        title={t('agentChat.repoPicker.noMatches')}
        description={t('agents.sessionList.tryDifferentSearch')}
      />
    ) : null;

  return (
    <View className="flex-1" style={style} onLayout={onLayout}>
      <FlashList<RepositoryRow>
        ref={listRef}
        style={LIST_STYLE}
        data={visibleRows}
        keyExtractor={(item: RepositoryRow | undefined, index) =>
          item ? repositoryKey(item) : String(index)
        }
        renderItem={renderRow}
        ListHeaderComponent={
          <View className={cn('px-4 pt-3', headerGapClass)}>
            {header}
            {searchable && <RepositorySearchField onChangeText={setSearch} />}
          </View>
        }
        ListEmptyComponent={noMatchState}
        ListFooterComponent={footer ? <View className="px-4">{footer}</View> : null}
        refreshControl={refreshControl}
        {...SEARCHABLE_PICKER_LIST_PROPS}
      />
    </View>
  );
}
