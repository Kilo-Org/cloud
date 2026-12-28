'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Lock, Unlock, Search } from 'lucide-react';
import { cn } from '@/lib/utils';

export type RepositoryId = string | number;

export type Repository<TId extends RepositoryId = number> = {
  id: TId;
  name: string;
  full_name: string;
  private: boolean;
};

/**
 * Rows are memoized with shallow prop comparison. Callers should keep
 * `repositories` entries and `renderRepositoryAccessory` referentially stable
 * (for example with `useMemo`/`useCallback`) so toggling a row only re-renders
 * that row instead of the whole visible window.
 */
export type RepositoryMultiSelectProps<TId extends RepositoryId = number> = {
  repositories: Repository<TId>[];
  selectedIds: TId[];
  onSelectionChange: (selectedIds: TId[]) => void;
  renderRepositoryAccessory?: (repository: Repository<TId>) => React.ReactNode;
  disabled?: boolean;
};

export const REPOSITORY_ROW_HEIGHT = 44;
export const REPOSITORY_ROW_GAP = 12;
export const REPOSITORY_ROW_STRIDE = REPOSITORY_ROW_HEIGHT + REPOSITORY_ROW_GAP;
export const REPOSITORY_OVERSCAN_ROWS = 4;
export const REPOSITORY_VIEWPORT_HEIGHT = 256;

export type RepositoryRowWindow = { start: number; end: number };

/**
 * Return the half-open row range to mount for a fixed-height viewport,
 * including overscan rows above and below. The range stays bounded by the
 * viewport and overscan regardless of the total number of repositories.
 */
export function computeRepositoryRowWindow(
  itemCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowStride: number = REPOSITORY_ROW_STRIDE,
  overscan: number = REPOSITORY_OVERSCAN_ROWS
): RepositoryRowWindow {
  if (itemCount <= 0) return { start: 0, end: 0 };

  const stride = rowStride > 0 ? rowStride : REPOSITORY_ROW_STRIDE;
  const totalHeight = itemCount * stride;
  const clampedViewportHeight = Math.max(0, viewportHeight);
  const maxScrollTop = Math.max(0, totalHeight - clampedViewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const firstVisible = Math.floor(clampedScrollTop / stride);
  const visibleRows = Math.ceil(clampedViewportHeight / stride) + 1;
  const clampedOverscan = Math.max(0, Math.floor(overscan));

  const start = Math.max(0, firstVisible - clampedOverscan);
  const end = Math.min(itemCount, firstVisible + visibleRows + clampedOverscan);
  return { start, end };
}

type RepositoryRowProps<TId extends RepositoryId> = {
  repository: Repository<TId>;
  isChecked: boolean;
  disabled: boolean;
  top: number;
  onToggle: (repoId: TId) => void;
  renderRepositoryAccessory?: (repository: Repository<TId>) => React.ReactNode;
};

const RepositoryRow = memo(function RepositoryRow<TId extends RepositoryId>({
  repository,
  isChecked,
  disabled,
  top,
  onToggle,
  renderRepositoryAccessory,
}: RepositoryRowProps<TId>) {
  return (
    <div
      className={cn(
        'hover:bg-accent absolute right-0 left-0 flex items-center gap-3 rounded-md px-2 transition-colors motion-reduce:transition-none',
        isChecked && 'bg-accent text-accent-foreground'
      )}
      style={{ top, height: REPOSITORY_ROW_HEIGHT }}
    >
      <Checkbox
        id={`repo-${repository.id}`}
        checked={isChecked}
        onCheckedChange={() => onToggle(repository.id)}
        disabled={disabled}
        className="shrink-0"
      />
      <label
        htmlFor={`repo-${repository.id}`}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch text-sm"
      >
        {repository.private ? (
          <Lock className="text-primary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <Unlock className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate font-mono">{repository.full_name}</span>
        {renderRepositoryAccessory?.(repository)}
      </label>
    </div>
  );
}) as <TId extends RepositoryId = number>(props: RepositoryRowProps<TId>) => React.ReactNode;

function RepositoryMultiSelectComponent<TId extends RepositoryId = number>({
  repositories,
  selectedIds,
  onSelectionChange,
  renderRepositoryAccessory,
  disabled = false,
}: RepositoryMultiSelectProps<TId>) {
  const [searchQuery, setSearchQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const filteredRepositories = useMemo(() => {
    if (!searchQuery.trim()) return repositories;

    const query = searchQuery.toLowerCase();
    return repositories.filter(repo => repo.full_name.toLowerCase().includes(query));
  }, [repositories, searchQuery]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const onSelectionChangeRef = useRef(onSelectionChange);
  const selectedIdsRef = useRef(selectedIds);
  const selectedIdSetRef = useRef(selectedIdSet);
  const disabledRef = useRef(disabled);
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange;
    selectedIdsRef.current = selectedIds;
    selectedIdSetRef.current = selectedIdSet;
    disabledRef.current = disabled;
  }, [onSelectionChange, selectedIds, selectedIdSet, disabled]);

  const handleToggle = useCallback((repoId: TId) => {
    if (disabledRef.current) return;
    const currentSelectedIds = selectedIdsRef.current;
    const newSelection = selectedIdSetRef.current.has(repoId)
      ? currentSelectedIds.filter(id => id !== repoId)
      : [...currentSelectedIds, repoId];

    onSelectionChangeRef.current(newSelection);
  }, []);

  const handleSelectAll = () => {
    if (disabled) return;
    onSelectionChange(repositories.map(repo => repo.id));
  };

  const handleDeselectAll = () => {
    if (disabled) return;
    onSelectionChange([]);
  };

  const handleScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  }, []);

  const handleSearchChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(event.target.value);
    setScrollTop(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, []);

  const rowWindow = useMemo(
    () =>
      computeRepositoryRowWindow(
        filteredRepositories.length,
        scrollTop,
        REPOSITORY_VIEWPORT_HEIGHT
      ),
    [filteredRepositories.length, scrollTop]
  );

  const visibleRepositories = useMemo(
    () => filteredRepositories.slice(rowWindow.start, rowWindow.end),
    [filteredRepositories, rowWindow.start, rowWindow.end]
  );

  const isAllSelected = selectedIds.length === repositories.length && repositories.length > 0;
  const isNoneSelected = selectedIds.length === 0;

  return (
    <div className="space-y-3">
      <div className="relative">
        <Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
        <Input
          type="text"
          placeholder="Search repositories..."
          aria-label="Search repositories"
          value={searchQuery}
          onChange={handleSearchChange}
          disabled={disabled}
          className="min-h-11 pl-9 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
        />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={handleSelectAll}
          disabled={disabled || isAllSelected}
          className="min-h-11 text-xs focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
        >
          Select All
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={handleDeselectAll}
          disabled={disabled || isNoneSelected}
          className="min-h-11 text-xs focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
        >
          Deselect All
        </Button>
      </div>

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="border-border bg-background h-64 overflow-y-auto rounded-md border"
      >
        {filteredRepositories.length === 0 ? (
          <div role="status" className="text-muted-foreground py-8 text-center text-sm">
            {searchQuery ? 'No repositories match your search' : 'No repositories available'}
          </div>
        ) : (
          <div className="p-4">
            <div
              className="relative"
              style={{
                height: filteredRepositories.length * REPOSITORY_ROW_STRIDE - REPOSITORY_ROW_GAP,
              }}
            >
              {visibleRepositories.map((repo, index) => (
                <RepositoryRow
                  key={repo.id}
                  repository={repo}
                  isChecked={selectedIdSet.has(repo.id)}
                  disabled={disabled}
                  top={(rowWindow.start + index) * REPOSITORY_ROW_STRIDE}
                  onToggle={handleToggle}
                  renderRepositoryAccessory={renderRepositoryAccessory}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="text-muted-foreground text-xs">
        {selectedIds.length} of {repositories.length} repositories selected
      </div>
    </div>
  );
}

export const RepositoryMultiSelect = memo(RepositoryMultiSelectComponent) as <
  TId extends RepositoryId = number,
>(
  props: RepositoryMultiSelectProps<TId>
) => React.ReactNode;
