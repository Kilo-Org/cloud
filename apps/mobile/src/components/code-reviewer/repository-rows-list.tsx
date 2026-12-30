import { FlashList, type FlashListRef } from '@shopify/flash-list';
import {
  memo,
  type ReactElement,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  type LayoutChangeEvent,
  type ScrollViewProps,
  type StyleProp,
  View,
  type ViewStyle,
} from 'react-native';
import Animated, { type AnimatedStyle } from 'react-native-reanimated';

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

type RepositoryId = RepositoryRow['id'];
type SelectionListener = () => void;

type RepositorySelectionStore = {
  setSelection: (ids: readonly RepositoryId[]) => void;
  flushSelection: () => void;
  setToggle: (toggle: (id: RepositoryId) => void) => void;
  isSelected: (id: RepositoryId) => boolean;
  toggle: (id: RepositoryId) => void;
  subscribeToId: (id: RepositoryId, listener: SelectionListener) => () => void;
};

// Selection lives in one list-scoped store so each row cell watches only its
// own repository id and bails out of re-renders for every other toggle. The
// controlled props remain the source of truth; the list syncs them into the
// store and notifies only the ids whose membership changed.
function createRepositorySelectionStore(
  initialIds: readonly RepositoryId[],
  initialToggle: (id: RepositoryId) => void
): RepositorySelectionStore {
  let selectedSet = new Set(initialIds);
  const pendingChangedIds = new Set<RepositoryId>();
  const listenersById = new Map<RepositoryId, Set<SelectionListener>>();
  let onToggle = initialToggle;

  return {
    setSelection: ids => {
      const nextSet = new Set(ids);
      for (const id of selectedSet) {
        if (!nextSet.has(id)) {
          pendingChangedIds.add(id);
        }
      }
      for (const id of nextSet) {
        if (!selectedSet.has(id)) {
          pendingChangedIds.add(id);
        }
      }
      selectedSet = nextSet;
    },
    flushSelection: () => {
      if (pendingChangedIds.size === 0) {
        return;
      }
      const changedIds = [...pendingChangedIds];
      pendingChangedIds.clear();
      for (const id of changedIds) {
        const listeners = listenersById.get(id);
        if (listeners) {
          const snapshot = [...listeners];
          for (const listener of snapshot) {
            listener();
          }
        }
      }
    },
    setToggle: toggle => {
      onToggle = toggle;
    },
    isSelected: id => selectedSet.has(id),
    toggle: id => {
      onToggle(id);
    },
    subscribeToId: (id, listener) => {
      let listeners = listenersById.get(id);
      if (!listeners) {
        listeners = new Set();
        listenersById.set(id, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = listenersById.get(id);
        if (!current) {
          return;
        }
        current.delete(listener);
        if (current.size === 0) {
          listenersById.delete(id);
        }
      };
    },
  };
}

type RepositoryRowCellProps = Readonly<{
  repo: RepositoryRow;
  showSeparator: boolean;
  selectionStore: RepositorySelectionStore;
  disabled: boolean;
}>;

const RepositoryRowCell = memo(function RepositoryRowCell({
  repo,
  showSeparator,
  selectionStore,
  disabled,
}: RepositoryRowCellProps) {
  const subscribe = useCallback(
    (listener: SelectionListener) => selectionStore.subscribeToId(repo.id, listener),
    [selectionStore, repo.id]
  );
  const getSelected = useCallback(
    () => selectionStore.isSelected(repo.id),
    [selectionStore, repo.id]
  );
  const selected = useSyncExternalStore(subscribe, getSelected, getSelected);
  const toggle = useCallback(() => {
    selectionStore.toggle(repo.id);
  }, [selectionStore, repo.id]);

  return (
    <RepoToggleRow
      repo={repo}
      selected={selected}
      disabled={disabled}
      // The rows are a flat list: full-bleed, the page gutter inside the row,
      // and one hairline between them.
      className={showSeparator ? 'border-b-[0.5px] border-hair-soft' : ''}
      onPress={toggle}
    />
  );
});

// `FlashList` takes styles, not classes: a list fills its frame, and the header
// and the rows draw the page gutter themselves.
const LIST_STYLE = { flex: 1 } satisfies ViewStyle;

function repositoryListKey(item: RepositoryRow | undefined, index: number): string {
  return item ? String(item.id) : String(index);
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
  style: StyleProp<AnimatedStyle<ViewStyle>>;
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
  const [selectionStore] = useState(() => createRepositorySelectionStore(selectedIds, onToggle));
  const syncedSelectedIdsRef = useRef(selectedIds);
  if (syncedSelectedIdsRef.current !== selectedIds) {
    syncedSelectedIdsRef.current = selectedIds;
    selectionStore.setSelection(selectedIds);
  }
  selectionStore.setToggle(onToggle);
  useLayoutEffect(() => {
    selectionStore.flushSelection();
  }, [selectionStore, selectedIds]);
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
        <RepositoryRowCell
          repo={item}
          showSeparator={index < visibleRows.length - 1}
          selectionStore={selectionStore}
          disabled={disabled}
        />
      );
    },
    [selectionStore, disabled, visibleRows.length]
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
    <Animated.View className="flex-1" style={style} onLayout={onLayout}>
      <FlashList<RepositoryRow>
        ref={listRef}
        style={LIST_STYLE}
        data={visibleRows}
        keyExtractor={repositoryListKey}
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
    </Animated.View>
  );
}
