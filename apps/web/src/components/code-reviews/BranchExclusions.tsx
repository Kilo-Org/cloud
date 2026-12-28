'use client';

import { useId, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { decideBranchExclusionAdd, type BranchExclusionAddDecision } from './branch-exclusion-add';

export type BranchExclusionRepositoryEntry = {
  repositoryId: number | string;
  repoFullName: string;
  branches: string[];
};

type BranchAdderProps = {
  decide: (value: string) => BranchExclusionAddDecision;
  onAccept: (branch: string) => void;
  disabled: boolean;
  label: string;
  description?: string;
};

function BranchAdder({ decide, onAccept, disabled, label, description }: BranchAdderProps) {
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
      <Label htmlFor={inputId} className="min-w-0 wrap-anywhere">
        {label}
      </Label>
      {description !== undefined && <p className="text-muted-foreground text-sm">{description}</p>}
      <div className="flex max-w-sm items-center gap-1.5">
        <Input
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
            className="hover:bg-accent min-h-11 max-w-full border-transparent disabled:opacity-50 sm:min-h-6"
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
 * The owner-wide skip list. It applies to every repository, including the ones
 * that are not in the review scope, so it lives in the global settings.
 */
export function GlobalSkipBranchesEditor({
  excludedBaseBranches,
  onExcludedBaseBranchesChange,
  repositoryEntryCount,
  disabled = false,
}: {
  excludedBaseBranches: string[];
  onExcludedBaseBranchesChange: (branches: string[]) => void;
  repositoryEntryCount: number;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <h3 className="text-base font-semibold">Skip branches for all repositories</h3>
        <p className="text-muted-foreground text-sm">
          Code Reviewer does not automatically review pull requests from these branches in any
          repository. Use exact, case-sensitive names. You can still start reviews and retries
          manually.
        </p>
        <p className="text-muted-foreground text-sm">
          Skipped reviews do not create a Kilo check. This can block merging if the check is
          required.
        </p>
      </div>
      <BranchAdder
        label="All repositories"
        disabled={disabled}
        decide={value =>
          decideBranchExclusionAdd({
            value,
            scope: 'global',
            existingBranches: excludedBaseBranches,
            repositoryEntryCount,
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
  );
}

/**
 * Additional skips for one repository. They add to the global list; they never
 * replace it. An entry exists only while it has at least one branch, so an
 * empty editor is never submitted.
 */
export function RepositorySkipBranchesEditor({
  branches,
  onBranchesChange,
  repositoryEntryCount,
  disabled = false,
}: {
  branches: string[];
  onBranchesChange: (branches: string[]) => void;
  repositoryEntryCount: number;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-2">
      <BranchAdder
        label="Additional skip branches"
        description="Adds to the global skip list. Global skips still apply to this repository."
        disabled={disabled}
        decide={value =>
          decideBranchExclusionAdd({
            value,
            scope: 'repository',
            existingBranches: branches,
            createsRepositoryEntry: branches.length === 0,
            repositoryEntryCount,
          })
        }
        onAccept={branch => onBranchesChange([...branches, branch])}
      />
      <BranchChips
        branches={branches}
        onRemove={branch => onBranchesChange(branches.filter(item => item !== branch))}
        disabled={disabled}
      />
    </div>
  );
}
