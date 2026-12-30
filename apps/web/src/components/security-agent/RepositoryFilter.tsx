'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Command, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { computeRepositoryRowWindow } from '@/components/code-reviews/RepositoryMultiSelect';
import { cn } from '@/lib/utils';

type Repository = {
  id: number;
  fullName: string;
  name: string;
  private: boolean;
};

type RepositoryFilterProps = {
  repositories: Repository[];
  value: string | undefined;
  onValueChange: (value: string | undefined) => void;
  isLoading?: boolean;
  id?: string;
  className?: string;
};

const ALL_REPOSITORIES_VALUE = '__all_repositories__';
const ALL_REPOSITORIES_LABEL = 'All repositories';
const REPOSITORY_FILTER_ROW_HEIGHT = 32;
const REPOSITORY_FILTER_OVERSCAN = 5;
const REPOSITORY_FILTER_VIEWPORT_HEIGHT = 256;

type IndexedRepository = {
  repository: Repository;
  fullName: string;
  lowerFullName: string;
};

function matchesTokens(haystack: string, tokens: string[]): boolean {
  for (const token of tokens) {
    if (!haystack.includes(token)) return false;
  }
  return true;
}

type RepositoryOptionProps = {
  id: number;
  fullName: string;
  top: number;
  onSelect: (fullName: string) => void;
};

const RepositoryOption = memo(function RepositoryOption({
  id,
  fullName,
  top,
  onSelect,
}: RepositoryOptionProps) {
  return (
    <CommandItem
      value={`${id}:${fullName}`}
      onSelect={() => onSelect(fullName)}
      style={{
        position: 'absolute',
        top,
        left: 0,
        right: 0,
        height: REPOSITORY_FILTER_ROW_HEIGHT,
      }}
      className="truncate"
    >
      <span className="truncate font-mono">{fullName}</span>
    </CommandItem>
  );
});

type RepositoryFilterContentProps = {
  repositories: Repository[];
  onSelectAll: () => void;
  onSelectRepository: (fullName: string) => void;
};

function RepositoryFilterContent({
  repositories,
  onSelectAll,
  onSelectRepository,
}: RepositoryFilterContentProps) {
  const [query, setQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const scrollTopRef = useRef(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);
  const pendingScrollTopRef = useRef(0);

  const tokens = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);

  const indexedRepositories = useMemo<IndexedRepository[]>(
    () =>
      repositories.map(repository => {
        const fullName = repository.fullName;
        return {
          repository,
          fullName,
          lowerFullName: fullName.toLowerCase(),
        };
      }),
    [repositories]
  );

  const filteredRepositories = useMemo(
    () =>
      tokens.length === 0
        ? indexedRepositories
        : indexedRepositories.filter(entry => matchesTokens(entry.lowerFullName, tokens)),
    [indexedRepositories, tokens]
  );

  const showAllRepositories =
    tokens.length === 0 || matchesTokens(ALL_REPOSITORIES_LABEL.toLowerCase(), tokens);
  const allOffset = showAllRepositories ? REPOSITORY_FILTER_ROW_HEIGHT : 0;
  const totalHeight = allOffset + filteredRepositories.length * REPOSITORY_FILTER_ROW_HEIGHT;
  const maxScrollTop = Math.max(0, totalHeight - REPOSITORY_FILTER_VIEWPORT_HEIGHT);
  const effectiveScrollTop = Math.min(scrollTop, maxScrollTop);

  const rowWindow = useMemo(
    () =>
      computeRepositoryRowWindow(
        filteredRepositories.length,
        Math.max(0, effectiveScrollTop - allOffset),
        REPOSITORY_FILTER_VIEWPORT_HEIGHT,
        REPOSITORY_FILTER_ROW_HEIGHT,
        REPOSITORY_FILTER_OVERSCAN
      ),
    [filteredRepositories.length, effectiveScrollTop, allOffset]
  );

  const visibleRepositories = useMemo(
    () => filteredRepositories.slice(rowWindow.start, rowWindow.end),
    [filteredRepositories, rowWindow.start, rowWindow.end]
  );

  const filteredLengthRef = useRef(filteredRepositories.length);
  const showAllRepositoriesRef = useRef(showAllRepositories);
  const rowWindowRef = useRef(rowWindow);
  filteredLengthRef.current = filteredRepositories.length;
  showAllRepositoriesRef.current = showAllRepositories;
  rowWindowRef.current = rowWindow;

  const cancelPendingFrame = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingFrame, [cancelPendingFrame]);

  useEffect(() => {
    cancelPendingFrame();
    const clampedScrollTop = Math.min(Math.max(0, scrollTopRef.current), maxScrollTop);
    pendingScrollTopRef.current = clampedScrollTop;
    if (clampedScrollTop !== scrollTopRef.current) {
      scrollTopRef.current = clampedScrollTop;
      setScrollTop(clampedScrollTop);
    }
    if (scrollContainerRef.current && scrollContainerRef.current.scrollTop !== clampedScrollTop) {
      scrollContainerRef.current.scrollTop = clampedScrollTop;
    }
  }, [cancelPendingFrame, maxScrollTop]);

  const handleScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    pendingScrollTopRef.current = event.currentTarget.scrollTop;
    if (frameRef.current !== null) return;

    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      const nextScrollTop = pendingScrollTopRef.current;
      const currentWindow = rowWindowRef.current;
      const nextWindow = computeRepositoryRowWindow(
        filteredLengthRef.current,
        Math.max(
          0,
          nextScrollTop - (showAllRepositoriesRef.current ? REPOSITORY_FILTER_ROW_HEIGHT : 0)
        ),
        REPOSITORY_FILTER_VIEWPORT_HEIGHT,
        REPOSITORY_FILTER_ROW_HEIGHT,
        REPOSITORY_FILTER_OVERSCAN
      );
      if (nextWindow.start === currentWindow.start && nextWindow.end === currentWindow.end) {
        return;
      }
      scrollTopRef.current = nextScrollTop;
      setScrollTop(nextScrollTop);
    });
  }, []);

  const handleQueryChange = useCallback(
    (nextQuery: string) => {
      cancelPendingFrame();
      scrollTopRef.current = 0;
      pendingScrollTopRef.current = 0;
      setQuery(nextQuery);
      setScrollTop(0);
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
      }
    },
    [cancelPendingFrame]
  );

  return (
    <Command shouldFilter={false}>
      <CommandInput
        value={query}
        onValueChange={handleQueryChange}
        placeholder="Search repositories..."
        aria-label="Search repositories"
      />
      <CommandList
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="max-h-none overflow-y-auto"
        style={{ height: REPOSITORY_FILTER_VIEWPORT_HEIGHT }}
      >
        <div className="relative" style={{ height: totalHeight }}>
          {showAllRepositories && (
            <CommandItem
              value={ALL_REPOSITORIES_VALUE}
              onSelect={onSelectAll}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: REPOSITORY_FILTER_ROW_HEIGHT,
              }}
            >
              {ALL_REPOSITORIES_LABEL}
            </CommandItem>
          )}
          {visibleRepositories.map((entry, index) => (
            <RepositoryOption
              key={entry.repository.id}
              id={entry.repository.id}
              fullName={entry.fullName}
              top={allOffset + (rowWindow.start + index) * REPOSITORY_FILTER_ROW_HEIGHT}
              onSelect={onSelectRepository}
            />
          ))}
        </div>
        {!showAllRepositories && filteredRepositories.length === 0 && (
          <div className="text-muted-foreground py-6 text-center text-sm">
            No repositories match your search
          </div>
        )}
      </CommandList>
    </Command>
  );
}

export function RepositoryFilter({
  repositories,
  value,
  onValueChange,
  isLoading,
  id,
  className,
}: RepositoryFilterProps) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (isLoading) setOpen(false);
  }, [isLoading]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (isLoading) return;
      setOpen(nextOpen);
    },
    [isLoading]
  );

  const handleValueChange = useCallback(
    (nextValue: string | undefined) => {
      onValueChange(nextValue);
      setOpen(false);
    },
    [onValueChange]
  );

  const handleSelectAll = useCallback(() => {
    handleValueChange(undefined);
  }, [handleValueChange]);

  const handleSelectRepository = useCallback(
    (fullName: string) => {
      handleValueChange(fullName);
    },
    [handleValueChange]
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          id={id}
          aria-expanded={open}
          aria-label={id ? undefined : 'Filter by repository'}
          disabled={isLoading}
          className={cn(
            'border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 flex h-9 w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm shadow-xs transition-[color,box-shadow] outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 sm:w-52',
            className
          )}
        >
          <span className="truncate">{value || ALL_REPOSITORIES_LABEL}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        {open && !isLoading && (
          <RepositoryFilterContent
            repositories={repositories}
            onSelectAll={handleSelectAll}
            onSelectRepository={handleSelectRepository}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
