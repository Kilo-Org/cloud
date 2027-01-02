'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Lock, RefreshCw, Search, Unlock } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import {
  REPOSITORY_PICKER_OVERSCAN,
  REPOSITORY_PICKER_VIEWPORT_HEIGHT,
  buildRepositoryPickerGroups,
  buildRepositoryPickerLayout,
  computeRepositoryPickerWindow,
  createRepositorySearchIndex,
  filterRepositoryPickerGroups,
  resolveRepositoryPickerScrollWindow,
  type RepositoryPartitions,
} from './repository-partitions';

export type NewSessionRepositoryPickerProps = {
  /** The full repository catalog; searching covers every entry, not only mounted rows. */
  repositories: RepositoryOption[];
  recentRepositories: RepositoryOption[];
  partitions: RepositoryPartitions;
  hasMultiplePlatforms: boolean;
  isSelected: (repo: RepositoryOption) => boolean;
  onSelect: (repo: RepositoryOption) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  /** Optional notice such as a Bitbucket reconnect link, rendered above the list. */
  notice?: ReactNode;
};

function firstOptionEntryIndex(
  entries: ReturnType<typeof buildRepositoryPickerLayout>['entries'],
  fromIndex: number,
  direction: 1 | -1
): number {
  const length = entries.length;
  if (length === 0) return -1;
  for (let steps = 0; steps < length; steps += 1) {
    const index = (((fromIndex + direction * (steps + 1)) % length) + length) % length;
    if (entries[index]?.type === 'option') return index;
  }
  return -1;
}

function lastOptionEntryIndex(
  entries: ReturnType<typeof buildRepositoryPickerLayout>['entries']
): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.type === 'option') return index;
  }
  return -1;
}

export function NewSessionRepositoryPicker({
  repositories,
  recentRepositories,
  partitions,
  hasMultiplePlatforms,
  isSelected,
  onSelect,
  onRefresh,
  isRefreshing,
  notice,
}: NewSessionRepositoryPickerProps) {
  const inputId = useId();
  const listId = `${inputId}-list`;
  const listRef = useRef<HTMLDivElement>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const [search, setSearch] = useState('');
  const [scrollTop, setScrollTop] = useState(0);

  const searchIndex = useMemo(() => createRepositorySearchIndex(repositories), [repositories]);
  const groups = useMemo(
    () => buildRepositoryPickerGroups(partitions, recentRepositories, hasMultiplePlatforms),
    [partitions, recentRepositories, hasMultiplePlatforms]
  );
  const filteredGroups = useMemo(
    () => filterRepositoryPickerGroups(groups, searchIndex, search),
    [groups, searchIndex, search]
  );
  const layout = useMemo(() => buildRepositoryPickerLayout(filteredGroups), [filteredGroups]);
  // Drop the active row whenever the layout changes so keyboard navigation
  // and Enter always target the row the user sees highlighted.
  const [activeLayout, setActiveLayout] = useState(layout);
  const [activeEntryIndex, setActiveEntryIndex] = useState(-1);
  if (activeLayout !== layout) {
    setActiveLayout(layout);
    setActiveEntryIndex(-1);
  }
  const visibleRange = computeRepositoryPickerWindow(
    layout,
    scrollTop,
    REPOSITORY_PICKER_VIEWPORT_HEIGHT,
    REPOSITORY_PICKER_OVERSCAN
  );
  const visibleEntries = layout.entries.slice(visibleRange.start, visibleRange.end);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const renderedRangeRef = useRef(visibleRange);
  renderedRangeRef.current = visibleRange;

  const activeEntry =
    activeEntryIndex >= 0 && activeEntryIndex < layout.entries.length
      ? layout.entries[activeEntryIndex]
      : undefined;
  const activeOptionId =
    activeEntry?.type === 'option' ? `${listId}-option-${activeEntryIndex}` : undefined;

  const handleSearchChange = useCallback((nextSearch: string) => {
    setSearch(nextSearch);
    setActiveEntryIndex(-1);
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, []);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const handleScroll = () => {
      if (scrollFrameRef.current !== null) return;
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = null;
        const currentList = listRef.current;
        if (!currentList) return;
        const nextScrollTop = currentList.scrollTop;
        const { changed } = resolveRepositoryPickerScrollWindow(
          layoutRef.current,
          nextScrollTop,
          REPOSITORY_PICKER_VIEWPORT_HEIGHT,
          renderedRangeRef.current
        );
        if (changed) setScrollTop(nextScrollTop);
      });
    };
    list.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      list.removeEventListener('scroll', handleScroll);
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
    };
  }, []);

  // Keep the active row inside the mounted virtual window as keyboard
  // navigation crosses the rendered range boundary.
  useEffect(() => {
    if (activeEntryIndex < 0 || activeEntryIndex >= layout.entries.length) return;
    const entry = layout.entries[activeEntryIndex];
    if (!entry || entry.type !== 'option') return;
    const rowTop = entry.top;
    const rowBottom = entry.top + entry.height;
    let nextScrollTop = scrollTop;
    if (rowTop < scrollTop) nextScrollTop = rowTop;
    else if (rowBottom > scrollTop + REPOSITORY_PICKER_VIEWPORT_HEIGHT) {
      nextScrollTop = rowBottom - REPOSITORY_PICKER_VIEWPORT_HEIGHT;
    }
    if (nextScrollTop !== scrollTop) {
      setScrollTop(nextScrollTop);
      if (listRef.current) listRef.current.scrollTop = nextScrollTop;
    }
  }, [activeEntryIndex, layout, scrollTop]);

  const selectEntry = useCallback(
    (index: number) => {
      const entry = layout.entries[index];
      if (!entry || entry.type !== 'option') return;
      onSelect(entry.repository);
    },
    [layout, onSelect]
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const nextIndex =
          activeEntryIndex < 0
            ? firstOptionEntryIndex(layout.entries, -1, 1)
            : firstOptionEntryIndex(layout.entries, activeEntryIndex, 1);
        if (nextIndex >= 0) setActiveEntryIndex(nextIndex);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        const previousIndex =
          activeEntryIndex < 0
            ? lastOptionEntryIndex(layout.entries)
            : firstOptionEntryIndex(layout.entries, activeEntryIndex, -1);
        if (previousIndex >= 0) setActiveEntryIndex(previousIndex);
      } else if (event.key === 'Enter') {
        if (activeEntryIndex < 0) return;
        const entry = layout.entries[activeEntryIndex];
        if (!entry || entry.type !== 'option') return;
        event.preventDefault();
        selectEntry(activeEntryIndex);
      }
    },
    [activeEntryIndex, layout, selectEntry]
  );

  return (
    <div className="bg-popover text-popover-foreground flex h-full w-full flex-col overflow-hidden rounded-md">
      <div className="flex items-center border-b pr-2">
        <div className="flex flex-1 items-center px-3" cmdk-input-wrapper="">
          <Search className="mr-2 h-4 w-4 shrink-0 opacity-50" />
          <input
            id={inputId}
            role="combobox"
            aria-expanded="true"
            aria-label="Search repositories"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            className="placeholder:text-muted-foreground flex h-10 w-full rounded-md bg-transparent py-3 text-sm outline-none disabled:cursor-not-allowed disabled:opacity-50"
            placeholder="Search repositories..."
            value={search}
            onChange={event => handleSearchChange(event.target.value)}
            onKeyDown={handleKeyDown}
          />
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={isRefreshing}
          className="text-muted-foreground hover:text-foreground shrink-0 rounded-sm p-1 disabled:opacity-50"
          aria-label="Refresh repositories"
          title="Refresh repositories"
        >
          <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
        </button>
      </div>
      {notice}
      {layout.entries.length === 0 ? (
        <div className="py-6 text-center text-sm">No repositories match your search</div>
      ) : null}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        className="max-h-64 overflow-x-hidden overflow-y-auto"
        style={{ maxHeight: REPOSITORY_PICKER_VIEWPORT_HEIGHT }}
      >
        {layout.entries.length > 0 && (
          <div style={{ position: 'relative', height: layout.totalHeight }}>
            {visibleEntries.map((entry, offset) => {
              const entryIndex = visibleRange.start + offset;
              if (entry.type === 'heading') {
                return (
                  <div
                    key={entry.key}
                    role="presentation"
                    className="text-muted-foreground px-3 py-1.5 text-xs font-medium"
                    style={{
                      position: 'absolute',
                      top: entry.top,
                      left: 0,
                      right: 0,
                      height: entry.height,
                    }}
                  >
                    {entry.heading}
                  </div>
                );
              }
              const selected = isSelected(entry.repository);
              const active = entryIndex === activeEntryIndex;
              return (
                <div
                  key={entry.key}
                  id={`${listId}-option-${entryIndex}`}
                  role="option"
                  aria-selected={active}
                  data-selected={active || undefined}
                  className={cn(
                    'data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none'
                  )}
                  style={{
                    position: 'absolute',
                    top: entry.top,
                    left: 4,
                    right: 4,
                    height: entry.height,
                  }}
                  onMouseMove={() => setActiveEntryIndex(entryIndex)}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => selectEntry(entryIndex)}
                >
                  {entry.repository.private ? (
                    <Lock className="size-3.5 text-yellow-500" />
                  ) : (
                    <Unlock className="size-3.5 text-gray-500" />
                  )}
                  <span className="truncate">{entry.repository.fullName}</span>
                  {entry.repository.platform === 'github' &&
                    entry.repository.githubAppType === 'lite' && (
                      <span className="text-muted-foreground text-xs">Lite</span>
                    )}
                  <Check
                    className={cn('ml-auto h-4 w-4', selected ? 'opacity-100' : 'opacity-0')}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
