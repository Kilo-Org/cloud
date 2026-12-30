'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Loader2, Lock, Unlock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { cn } from '@/lib/utils';
import {
  buildRepositoryListLayout,
  computeRepositoryWindow,
  createRepositorySearchIndex,
  filterRepositorySearchIndex,
  groupRepositories,
  REPOSITORY_OVERSCAN,
  REPOSITORY_ROW_HEIGHT,
  REPOSITORY_VIEWPORT_HEIGHT,
  resolveRepositoryScrollWindow,
  type RepositoryOption,
} from './repo-picker-options';

export type RepositoryPickerProps = {
  repositories: RepositoryOption[];
  hasMultiplePlatforms: boolean;
  selectedRepo: string;
  onSelect: (repoKey: string) => void;
  isLoading?: boolean;
};

export function RepositoryPicker({
  repositories,
  hasMultiplePlatforms,
  selectedRepo,
  onSelect,
  isLoading = false,
}: RepositoryPickerProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollFrameRef = useRef<number | null>(null);

  const searchIndex = useMemo(() => createRepositorySearchIndex(repositories), [repositories]);
  const filteredRepositories = useMemo(
    () => filterRepositorySearchIndex(searchIndex, search),
    [searchIndex, search]
  );
  const layout = useMemo(() => {
    const groups = groupRepositories(filteredRepositories, hasMultiplePlatforms);
    return buildRepositoryListLayout(groups);
  }, [filteredRepositories, hasMultiplePlatforms]);
  const visibleRange = computeRepositoryWindow(
    layout,
    scrollTop,
    REPOSITORY_VIEWPORT_HEIGHT,
    REPOSITORY_OVERSCAN
  );
  const visibleEntries = layout.entries.slice(visibleRange.start, visibleRange.end);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const renderedRangeRef = useRef(visibleRange);
  renderedRangeRef.current = visibleRange;

  const resetListState = useCallback(() => {
    setSearch('');
    setScrollTop(0);
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }
    listRef.current?.scrollTo({ top: 0 });
  }, []);

  const handleSearchChange = useCallback((nextSearch: string) => {
    setSearch(nextSearch);
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }
    setScrollTop(0);
    listRef.current?.scrollTo({ top: 0 });
  }, []);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setPopoverOpen(nextOpen);
      if (!nextOpen) resetListState();
    },
    [resetListState]
  );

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
        const { changed } = resolveRepositoryScrollWindow(
          layoutRef.current,
          nextScrollTop,
          REPOSITORY_VIEWPORT_HEIGHT,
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
  }, [popoverOpen]);

  const handleSelect = useCallback(
    (repoKey: string) => {
      handleOpenChange(false);
      onSelect(repoKey);
    },
    [handleOpenChange, onSelect]
  );

  const selectedName = selectedRepo ? selectedRepo.slice(selectedRepo.indexOf(':') + 1) : '';

  return (
    <Popover modal open={popoverOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          role="combobox"
          aria-expanded={popoverOpen}
          className="min-w-0 flex-1 justify-between font-normal"
          disabled={isLoading}
        >
          <span className="truncate">
            {selectedRepo ? (
              selectedName
            ) : (
              <span className="text-muted-foreground">Select repository…</span>
            )}
          </span>
          {isLoading ? (
            <Loader2 className="ml-2 h-3.5 w-3.5 shrink-0 animate-spin" />
          ) : (
            <ChevronDown className="text-muted-foreground ml-2 h-3.5 w-3.5 shrink-0" />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0">
        <Command shouldFilter={false}>
          <CommandInput placeholder="Search repositories..." onValueChange={handleSearchChange} />
          <CommandEmpty>No repositories match your search</CommandEmpty>
          <CommandList
            ref={listRef}
            className="max-h-64 overflow-auto"
            style={{ maxHeight: REPOSITORY_VIEWPORT_HEIGHT }}
          >
            {layout.entries.length > 0 && (
              <div style={{ position: 'relative', height: layout.totalHeight }}>
                {visibleEntries.map(entry =>
                  entry.type === 'heading' ? (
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
                  ) : (
                    <RepositoryRow
                      key={entry.key}
                      repository={entry.repository}
                      isSelected={
                        `${entry.repository.platform}:${entry.repository.fullName}` === selectedRepo
                      }
                      top={entry.top}
                      onSelect={handleSelect}
                    />
                  )
                )}
              </div>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function RepositoryRow({
  repository,
  isSelected,
  top,
  onSelect,
}: {
  repository: RepositoryOption;
  isSelected: boolean;
  top: number;
  onSelect: (repoKey: string) => void;
}) {
  return (
    <CommandItem
      value={`${repository.platform}:${repository.fullName}`}
      onSelect={onSelect}
      className="flex items-center gap-2"
      style={{
        position: 'absolute',
        top,
        left: 4,
        right: 4,
        height: REPOSITORY_ROW_HEIGHT,
      }}
    >
      {repository.private ? (
        <Lock className="size-3.5 text-yellow-500" />
      ) : (
        <Unlock className="size-3.5 text-gray-500" />
      )}
      <span className="truncate">{repository.fullName}</span>
      <Check className={cn('ml-auto h-4 w-4', isSelected ? 'opacity-100' : 'opacity-0')} />
    </CommandItem>
  );
}
