'use client';

import { useId, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { decideBranchExclusionAdd, type BranchExclusionAddDecision } from './branch-exclusion-add';

export type BranchExclusionRepositoryEntry = {
  repositoryId: number | string;
  repoFullName: string;
  branches: string[];
};

export type BranchExclusionsSectionProps = {
  availableRepositories: Array<{ id: number | string; full_name: string }>;
  excludedBaseBranches: string[];
  onExcludedBaseBranchesChange: (branches: string[]) => void;
  repositoryExcludedBaseBranches: BranchExclusionRepositoryEntry[];
  onRepositoryExcludedBaseBranchesChange: (entries: BranchExclusionRepositoryEntry[]) => void;
  disabled?: boolean;
};

// Stored repository IDs may be a number or a string, and `17` and `"17"` are two different
// repositories. A presentation key must keep them apart, so it prefixes the type.
function repositoryKey(repositoryId: number | string): string {
  return `${typeof repositoryId === 'number' ? 'n' : 's'}:${repositoryId}`;
}

function BranchAdder({
  decide,
  onAccept,
  disabled,
  label,
}: {
  decide: (value: string) => BranchExclusionAddDecision;
  onAccept: (branch: string) => void;
  disabled: boolean;
  label: string;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  const submit = () => {
    const decision = decide(value);
    if (decision.accepted) {
      onAccept(decision.branch);
      setValue('');
      setError(null);
      return;
    }
    if (decision.silent) {
      setValue('');
      setError(null);
      return;
    }
    // Keep the text so the person can correct it.
    setError(decision.error);
  };

  return (
    <div className="space-y-1">
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          value={value}
          onChange={event => {
            setValue(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
          placeholder="branch-name"
          aria-label={label}
          aria-invalid={error !== null}
          aria-describedby={error !== null ? errorId : undefined}
          disabled={disabled}
          className="min-h-11 sm:min-h-9"
        />
        <Button
          type="button"
          variant="outline"
          onClick={submit}
          disabled={disabled || value.trim() === ''}
          className="min-h-11 sm:min-h-9 sm:w-auto"
        >
          <Plus />
          Add
        </Button>
      </div>
      {error !== null && (
        <p id={errorId} role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
    </div>
  );
}

function BranchChips({
  branches,
  onRemove,
  disabled,
}: {
  branches: string[];
  onRemove: (branch: string) => void;
  disabled: boolean;
}) {
  if (branches.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {branches.map(branch => (
        <Badge key={branch} variant="secondary" className="gap-1">
          {branch}
          <button
            type="button"
            onClick={() => onRemove(branch)}
            disabled={disabled}
            aria-label={`Remove ${branch}`}
            className="disabled:opacity-50"
          >
            <X className="size-3" />
          </button>
        </Badge>
      ))}
    </div>
  );
}

/**
 * Editor for the target branches excluded from automatic reviews, shared by
 * the GitHub/GitLab and Bitbucket Code Reviewer settings forms.
 *
 * It owns no requests: the forms load the current lists and the available
 * repositories and save both lists. A repository entry is created only when its
 * first branch is added and dropped when its last branch is removed, so an empty
 * entry is never submitted.
 */
export function BranchExclusionsSection({
  availableRepositories,
  excludedBaseBranches,
  onExcludedBaseBranchesChange,
  repositoryExcludedBaseBranches,
  onRepositoryExcludedBaseBranchesChange,
  disabled = false,
}: BranchExclusionsSectionProps) {
  const [pendingRepositoryKey, setPendingRepositoryKey] = useState<string | null>(null);

  const listedRepositoryKeys = new Set(
    repositoryExcludedBaseBranches.map(entry => repositoryKey(entry.repositoryId))
  );
  const addableRepositories = availableRepositories.filter(
    repository => !listedRepositoryKeys.has(repositoryKey(repository.id))
  );

  const setRepositoryBranches = (entry: BranchExclusionRepositoryEntry, branches: string[]) => {
    if (branches.length === 0) {
      onRepositoryExcludedBaseBranchesChange(
        repositoryExcludedBaseBranches.filter(
          candidate => repositoryKey(candidate.repositoryId) !== repositoryKey(entry.repositoryId)
        )
      );
      return;
    }
    onRepositoryExcludedBaseBranchesChange(
      repositoryExcludedBaseBranches.map(candidate =>
        repositoryKey(candidate.repositoryId) === repositoryKey(entry.repositoryId)
          ? { ...candidate, branches }
          : candidate
      )
    );
  };

  const addBranchToPendingRepository = (branch: string) => {
    const repository = addableRepositories.find(
      candidate => repositoryKey(candidate.id) === pendingRepositoryKey
    );
    if (!repository) return;
    onRepositoryExcludedBaseBranchesChange([
      ...repositoryExcludedBaseBranches,
      { repositoryId: repository.id, repoFullName: repository.full_name, branches: [branch] },
    ]);
    setPendingRepositoryKey(null);
  };

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="space-y-1">
        <Label className="text-base font-semibold">Target branches</Label>
        <p className="text-muted-foreground text-sm">
          Automatic reviews are skipped when a pull request targets one of these branches. Matching
          is exact and case-sensitive. Manual reviews and retries still run on excluded branches. An
          excluded branch gets no new Kilo check, which can block merging where that check is
          required.
        </p>
      </div>

      <div className="space-y-2">
        <Label>Target branches (all repositories)</Label>
        <BranchChips
          branches={excludedBaseBranches}
          onRemove={branch =>
            onExcludedBaseBranchesChange(excludedBaseBranches.filter(item => item !== branch))
          }
          disabled={disabled}
        />
        <BranchAdder
          label="Excluded branch for all repositories"
          disabled={disabled}
          decide={value =>
            decideBranchExclusionAdd({
              value,
              scope: 'global',
              existingBranches: excludedBaseBranches,
              repositoryEntryCount: repositoryExcludedBaseBranches.length,
            })
          }
          onAccept={branch => onExcludedBaseBranchesChange([...excludedBaseBranches, branch])}
        />
      </div>

      <div className="space-y-3 border-t pt-4">
        <Label>Target branches (per repository)</Label>
        {repositoryExcludedBaseBranches.map(entry => (
          <div key={repositoryKey(entry.repositoryId)} className="space-y-2 rounded-md border p-3">
            <span className="truncate text-sm" title={entry.repoFullName}>
              {entry.repoFullName}
            </span>
            <BranchChips
              branches={entry.branches}
              onRemove={branch =>
                setRepositoryBranches(
                  entry,
                  entry.branches.filter(item => item !== branch)
                )
              }
              disabled={disabled}
            />
            <BranchAdder
              label={`Excluded branch for ${entry.repoFullName}`}
              disabled={disabled}
              decide={value =>
                decideBranchExclusionAdd({
                  value,
                  scope: 'repository',
                  existingBranches: entry.branches,
                  repositoryEntryCount: repositoryExcludedBaseBranches.length,
                })
              }
              onAccept={branch => setRepositoryBranches(entry, [...entry.branches, branch])}
            />
          </div>
        ))}

        {addableRepositories.length > 0 && (
          <div className="flex flex-col gap-2 pt-1 sm:flex-row">
            <Select
              value={pendingRepositoryKey ?? ''}
              onValueChange={setPendingRepositoryKey}
              disabled={disabled}
            >
              <SelectTrigger className="min-h-11 w-full sm:min-h-9">
                <SelectValue placeholder="Add a repository" />
              </SelectTrigger>
              <SelectContent>
                {addableRepositories.map(repository => (
                  <SelectItem
                    key={repositoryKey(repository.id)}
                    value={repositoryKey(repository.id)}
                  >
                    {repository.full_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {/* Keyed by the selection so changing or resetting it clears any half-typed branch. */}
            <BranchAdder
              key={pendingRepositoryKey ?? 'no-repository'}
              label="Excluded branch for the selected repository"
              disabled={disabled || pendingRepositoryKey === null}
              decide={value =>
                decideBranchExclusionAdd({
                  value,
                  scope: 'repository',
                  existingBranches: [],
                  createsRepositoryEntry: true,
                  repositoryEntryCount: repositoryExcludedBaseBranches.length,
                })
              }
              onAccept={addBranchToPendingRepository}
            />
          </div>
        )}
      </div>
    </div>
  );
}
