'use client';

import { useId, useRef, useState } from 'react';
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

type SkipBranchesSectionProps = {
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
  inputRef,
}: {
  decide: (value: string) => BranchExclusionAddDecision;
  onAccept: (branch: string) => void;
  disabled: boolean;
  label: string;
  inputRef?: (input: HTMLInputElement | null) => void;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const errorId = `${inputId}-error`;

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
    setError(decision.error);
  };

  return (
    <div className="space-y-1.5">
      <Label htmlFor={inputId} className="min-w-0 wrap-anywhere" title={label}>
        {label}
      </Label>
      <div className="flex max-w-sm items-center gap-1.5">
        <Input
          ref={inputRef}
          id={inputId}
          value={value}
          onChange={event => {
            setValue(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder="branch-name"
          aria-invalid={error !== null}
          aria-describedby={error !== null ? errorId : undefined}
          disabled={disabled}
          className="h-11 min-w-0 sm:h-8"
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={submit}
          disabled={disabled || value.trim() === ''}
          className="h-11 shrink-0 sm:h-8"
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
    <ul className="flex flex-wrap gap-1.5">
      {branches.map(branch => (
        <li key={branch} className="max-w-full">
          <Badge
            asChild
            variant="secondary"
            className="min-h-11 max-w-full border-transparent hover:bg-accent disabled:opacity-50 sm:min-h-6"
          >
            <button
              type="button"
              onClick={() => onRemove(branch)}
              disabled={disabled}
              aria-label={`Remove ${branch}`}
              title={branch}
            >
              <span className="truncate">{branch}</span>
              <X aria-hidden="true" className="shrink-0" />
            </button>
          </Badge>
        </li>
      ))}
    </ul>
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
export function SkipBranchesSection({
  availableRepositories,
  excludedBaseBranches,
  onExcludedBaseBranchesChange,
  repositoryExcludedBaseBranches,
  onRepositoryExcludedBaseBranchesChange,
  disabled = false,
}: SkipBranchesSectionProps) {
  const [pendingRepositoryKey, setPendingRepositoryKey] = useState<string | null>(null);
  const focusRepositoryKey = useRef<string | null>(null);
  const repositoryPickerId = useId();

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
    focusRepositoryKey.current = repositoryKey(repository.id);
    onRepositoryExcludedBaseBranchesChange([
      ...repositoryExcludedBaseBranches,
      { repositoryId: repository.id, repoFullName: repository.full_name, branches: [branch] },
    ]);
    setPendingRepositoryKey(null);
  };

  return (
    <div className="space-y-4">
      <div className="space-y-0.5">
        <h3 className="text-base font-semibold">Skip branches</h3>
        <p className="text-muted-foreground text-sm">
          Code Reviewer does not automatically review pull requests into these branches. Use exact,
          case-sensitive names. You can still start reviews and retries manually.
        </p>
        <p className="text-muted-foreground text-sm">
          Skipped reviews do not create a Kilo check. This can block merging if the check is
          required.
        </p>
      </div>

      <div className="space-y-2">
        <BranchAdder
          label="All repositories"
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
        <BranchChips
          branches={excludedBaseBranches}
          onRemove={branch =>
            onExcludedBaseBranchesChange(excludedBaseBranches.filter(item => item !== branch))
          }
          disabled={disabled}
        />
      </div>

      <div className="space-y-3">
        {repositoryExcludedBaseBranches.length > 0 && (
          <h4 className="text-sm font-medium">Per repository</h4>
        )}
        {repositoryExcludedBaseBranches.map(entry => (
          <div key={repositoryKey(entry.repositoryId)} className="space-y-2">
            <BranchAdder
              label={entry.repoFullName}
              inputRef={input => {
                if (input && focusRepositoryKey.current === repositoryKey(entry.repositoryId)) {
                  focusRepositoryKey.current = null;
                  input.focus();
                }
              }}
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
          </div>
        ))}

        {addableRepositories.length > 0 && (
          <div className="space-y-2">
            <div className="space-y-1.5">
              <Label htmlFor={repositoryPickerId}>Add a repository</Label>
              <Select
                value={pendingRepositoryKey ?? ''}
                onValueChange={setPendingRepositoryKey}
                disabled={disabled}
              >
                <SelectTrigger
                  id={repositoryPickerId}
                  size="sm"
                  className="min-h-11 w-full max-w-sm sm:min-h-8"
                >
                  <SelectValue placeholder="Choose a repository" />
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
            </div>
            {pendingRepositoryKey !== null && (
              <BranchAdder
                key={pendingRepositoryKey}
                label="Branch to skip"
                disabled={disabled}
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
            )}
          </div>
        )}
      </div>
    </div>
  );
}
