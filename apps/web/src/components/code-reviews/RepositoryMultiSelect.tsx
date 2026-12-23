'use client';

import { memo, useMemo, useState } from 'react';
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

export type RepositoryMultiSelectProps<TId extends RepositoryId = number> = {
  repositories: Repository<TId>[];
  selectedIds: TId[];
  onSelectionChange: (selectedIds: TId[]) => void;
  renderRepositoryAccessory?: (repository: Repository<TId>) => React.ReactNode;
  disabled?: boolean;
};

function RepositoryMultiSelectComponent<TId extends RepositoryId = number>({
  repositories,
  selectedIds,
  onSelectionChange,
  renderRepositoryAccessory,
  disabled = false,
}: RepositoryMultiSelectProps<TId>) {
  const [searchQuery, setSearchQuery] = useState('');

  const filteredRepositories = useMemo(() => {
    if (!searchQuery.trim()) return repositories;

    const query = searchQuery.toLowerCase();
    return repositories.filter(repo => repo.full_name.toLowerCase().includes(query));
  }, [repositories, searchQuery]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const handleToggle = (repoId: TId) => {
    if (disabled) return;
    const newSelection = selectedIdSet.has(repoId)
      ? selectedIds.filter(id => id !== repoId)
      : [...selectedIds, repoId];

    onSelectionChange(newSelection);
  };

  const handleSelectAll = () => {
    if (disabled) return;
    onSelectionChange(repositories.map(repo => repo.id));
  };

  const handleDeselectAll = () => {
    if (disabled) return;
    onSelectionChange([]);
  };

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
          onChange={e => setSearchQuery(e.target.value)}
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

      <div className="border-border bg-background h-64 overflow-y-auto rounded-md border">
        <div className="space-y-3 p-4">
          {filteredRepositories.length === 0 ? (
            <div role="status" className="text-muted-foreground py-8 text-center text-sm">
              {searchQuery ? 'No repositories match your search' : 'No repositories available'}
            </div>
          ) : (
            filteredRepositories.map(repo => {
              const isChecked = selectedIdSet.has(repo.id);

              return (
                <div
                  key={repo.id}
                  className={cn(
                    'hover:bg-accent flex min-h-11 items-center gap-3 rounded-md px-2 transition-colors motion-reduce:transition-none sm:min-h-9',
                    isChecked && 'bg-accent text-accent-foreground'
                  )}
                >
                  <Checkbox
                    id={`repo-${repo.id}`}
                    checked={isChecked}
                    onCheckedChange={() => handleToggle(repo.id)}
                    disabled={disabled}
                    className="shrink-0"
                  />
                  <label
                    htmlFor={`repo-${repo.id}`}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch text-sm"
                  >
                    {repo.private ? (
                      <Lock className="text-primary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <Unlock
                        className="text-muted-foreground h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate font-mono">{repo.full_name}</span>
                    {renderRepositoryAccessory?.(repo)}
                  </label>
                </div>
              );
            })
          )}
        </div>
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
