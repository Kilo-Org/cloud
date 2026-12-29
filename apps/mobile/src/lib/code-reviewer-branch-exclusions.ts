import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { useMemo, useState } from 'react';

import { type ConfigPatch } from '@/lib/code-reviewer-config';

/** Matches the storage caps in `@kilocode/db/schema-types` (mobile does not import db). */
export const MAX_EXCLUDED_BASE_BRANCHES = 100;
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;

export type BranchExclusionAddScope = 'global' | 'repository';

export type BranchExclusionAddFailure =
  | 'invalid'
  | 'repositoryLimit'
  | 'globalLimit'
  | 'repositoryBranchLimit';

export type BranchExclusionAddDecision =
  | { accepted: true; branch: string }
  /** Blank input or a duplicate: no change and no error. */
  | { accepted: false; silent: true }
  /** Invalid name or a reached limit: keep the text and show the failure copy. */
  | { accepted: false; silent: false; failure: BranchExclusionAddFailure };

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    // Unicode control characters (Cc): C0, DEL and C1. Checked by code point
    // because Hermes does not support the General Category property escape.
    if (code <= 31 || (code >= 127 && code <= 159)) {
      return true;
    }
  }
  return false;
}

/**
 * The one add decision for a target-branch field, matching the storage schema:
 * trim surrounding whitespace, reject remaining whitespace and Unicode control
 * characters, cap lengths at 1–255, treat blank and duplicate (post-trim,
 * case-sensitive) entries as silent no-ops, and enforce the list caps.
 */
export function decideBranchExclusionAdd(input: {
  value: string;
  scope: BranchExclusionAddScope;
  existingBranches: readonly string[];
  createsRepositoryEntry?: boolean;
  repositoryEntryCount: number;
}): BranchExclusionAddDecision {
  const trimmed = input.value.trim();
  if (trimmed === '') {
    return { accepted: false, silent: true };
  }
  if (trimmed.length > 255 || /\s/.test(trimmed) || hasControlCharacter(trimmed)) {
    return { accepted: false, silent: false, failure: 'invalid' };
  }
  if (input.existingBranches.includes(trimmed)) {
    return { accepted: false, silent: true };
  }
  if (
    input.createsRepositoryEntry &&
    input.repositoryEntryCount >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES
  ) {
    return { accepted: false, silent: false, failure: 'repositoryLimit' };
  }
  if (input.scope === 'global' && input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES) {
    return { accepted: false, silent: false, failure: 'globalLimit' };
  }
  if (
    input.scope === 'repository' &&
    input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY
  ) {
    return { accepted: false, silent: false, failure: 'repositoryBranchLimit' };
  }
  return { accepted: true, branch: trimmed };
}

/** The exact-typed repository entry's branches, or an empty list when absent. */
export function branchesForRepository(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  repositoryId: number | string
): string[] {
  return entries.find(entry => entry.repositoryId === repositoryId)?.branches ?? [];
}

/**
 * Replaces one repository's entry with `branches`, matching `repositoryId` by
 * exact typed value (so `17` and `'17'` stay distinct). Every unrelated entry
 * is preserved verbatim, and an empty list removes the entry instead of
 * submitting `branches: []`.
 */
export function upsertRepositoryExcludedBaseBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  repository: Pick<RepositoryExcludedBaseBranchesInput, 'repositoryId' | 'repoFullName'>,
  branches: readonly string[]
): RepositoryExcludedBaseBranchesInput[] {
  const others = entries.filter(entry => entry.repositoryId !== repository.repositoryId);
  if (branches.length === 0) {
    return others;
  }
  const next: RepositoryExcludedBaseBranchesInput = {
    repositoryId: repository.repositoryId,
    repoFullName: repository.repoFullName,
    branches: [...branches],
  };
  const existingIndex = entries.findIndex(entry => entry.repositoryId === repository.repositoryId);
  if (existingIndex === -1) {
    return [...entries, next];
  }
  return entries.map((entry, index) => (index === existingIndex ? next : entry));
}

/**
 * The handlers that edit per-repository skip branches. The list is persisted
 * whole, so each edit replaces just its repository entry and leaves every other
 * repository verbatim; clearing removes the entry rather than sending an empty
 * branch list.
 */
export function repositoryExcludedBaseBranchesHandlers(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  save: (patch: ConfigPatch) => void
) {
  const setBranches = (
    repositoryId: number | string,
    repoFullName: string,
    branches: readonly string[]
  ) => {
    save({
      repositoryExcludedBaseBranches: upsertRepositoryExcludedBaseBranches(
        entries,
        { repositoryId, repoFullName },
        branches
      ),
    });
  };
  const clear = (repositoryId: number | string, repoFullName: string) => {
    save({
      repositoryExcludedBaseBranches: upsertRepositoryExcludedBaseBranches(
        entries,
        { repositoryId, repoFullName },
        []
      ),
    });
  };
  return { setBranches, clear };
}

type SkipBranchesRepository = { id: number | string; fullName: string };

const EMPTY_REPOSITORY_EXCLUDED_BASE_BRANCHES: RepositoryExcludedBaseBranchesInput[] = [];

/**
 * The shared state behind the Repositories screen's skip-branch section and
 * sheet. Edits persist through the same config patch as every other field, so
 * an absent list in the patch leaves stored exclusions untouched.
 */
export function useRepositorySkipBranches(
  data: { repositoryExcludedBaseBranches: RepositoryExcludedBaseBranchesInput[] } | undefined,
  save: { mutate: (patch: ConfigPatch) => void; isPending: boolean },
  repositories: readonly SkipBranchesRepository[]
) {
  const entries = data?.repositoryExcludedBaseBranches ?? EMPTY_REPOSITORY_EXCLUDED_BASE_BRANCHES;
  const [selectedRepository, setSelectedRepository] = useState<SkipBranchesRepository | null>(null);
  const { setBranches, clear } = useMemo(
    () => repositoryExcludedBaseBranchesHandlers(entries, save.mutate),
    [entries, save.mutate]
  );
  const handleAddBranch = (branch: string) => {
    if (selectedRepository === null) {
      return;
    }
    const current = branchesForRepository(entries, selectedRepository.id);
    setBranches(selectedRepository.id, selectedRepository.fullName, [...current, branch]);
  };
  const handleRemoveBranch = (branch: string) => {
    if (selectedRepository === null) {
      return;
    }
    const current = branchesForRepository(entries, selectedRepository.id);
    setBranches(
      selectedRepository.id,
      selectedRepository.fullName,
      current.filter(item => item !== branch)
    );
  };
  return {
    sectionProps: {
      repositories,
      entries,
      disabled: save.isPending,
      onOpen: setSelectedRepository,
      onClear: (repository: SkipBranchesRepository) => {
        clear(repository.id, repository.fullName);
      },
    },
    sheetProps:
      selectedRepository === null
        ? null
        : {
            visible: true,
            repository: selectedRepository,
            branches: branchesForRepository(entries, selectedRepository.id),
            repositoryEntryCount: entries.length,
            disabled: save.isPending,
            onAddBranch: handleAddBranch,
            onRemoveBranch: handleRemoveBranch,
            onClose: () => {
              setSelectedRepository(null);
            },
          },
  };
}
