import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';

import { type ConfigPatch } from '@/lib/code-reviewer-config';

/**
 * Skipped base branch validation, mirroring the persistence schema
 * (`ExcludedBaseBranchNameSchema` and the branch/repository caps): trim the
 * input, treat blank input and exact case-sensitive duplicates as silent
 * no-ops, reject names over 255 characters or containing whitespace/control
 * characters, and enforce the global, per-repository, and repository-entry
 * limits in the same order as the web form.
 */
export const MAX_EXCLUDED_BASE_BRANCHES = 100;
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;

const MAX_BRANCH_NAME_LENGTH = 255;

export type ExcludedBranchAddError = 'invalid' | 'limit';

type ExcludedBranchAddScope = 'global' | 'repository';

type ExcludedBranchAddInput = {
  value: string;
  scope: ExcludedBranchAddScope;
  existingBranches: readonly string[];
  /** True when accepting would create a new repository entry (its first branch). */
  createsRepositoryEntry?: boolean;
  /** Number of repository entries currently configured. */
  repositoryEntryCount: number;
};

type ExcludedBranchAddDecision =
  | { accepted: true; branch: string }
  /** Blank input or an exact case-sensitive duplicate: clear the field, no error. */
  | { accepted: false; silent: true }
  /** Invalid name or reached cap: keep the text and show `error`. */
  | { accepted: false; silent: false; error: ExcludedBranchAddError };

export function decideExcludedBranchAdd(input: ExcludedBranchAddInput): ExcludedBranchAddDecision {
  const branch = input.value.trim();
  if (branch === '') {
    return { accepted: false, silent: true };
  }
  if (branch.length > MAX_BRANCH_NAME_LENGTH || /\s/.test(branch) || /\p{Cc}/u.test(branch)) {
    return { accepted: false, silent: false, error: 'invalid' };
  }
  if (input.existingBranches.includes(branch)) {
    return { accepted: false, silent: true };
  }
  if (
    input.createsRepositoryEntry === true &&
    input.repositoryEntryCount >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES
  ) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  if (input.scope === 'global' && input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  if (
    input.scope === 'repository' &&
    input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY
  ) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  return { accepted: true, branch };
}

export function decideGlobalExcludedBranchAdd(input: {
  value: string;
  existingBranches: readonly string[];
}): ExcludedBranchAddDecision {
  return decideExcludedBranchAdd({
    value: input.value,
    scope: 'global',
    existingBranches: input.existingBranches,
    repositoryEntryCount: 0,
  });
}

export type RepositoryExclusionTarget = Readonly<{
  id: number | string;
  fullName: string;
}>;

function mergeDuplicateEntries(
  entries: readonly RepositoryExcludedBaseBranchesInput[]
): RepositoryExcludedBaseBranchesInput[] {
  // Exact typed equality: number 17 and string "17" are different repositories.
  const merged = new Map<number | string, RepositoryExcludedBaseBranchesInput>();
  for (const entry of entries) {
    const current = merged.get(entry.repositoryId);
    if (!current) {
      merged.set(entry.repositoryId, {
        repositoryId: entry.repositoryId,
        repoFullName: entry.repoFullName,
        branches: [...entry.branches],
      });
    } else {
      for (const branch of entry.branches) {
        if (!current.branches.includes(branch)) {
          current.branches.push(branch);
        }
      }
    }
  }
  return [...merged.values()].filter(entry => entry.branches.length > 0);
}

function branchesForRepository(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  repositoryId: number | string
): string[] {
  const branches: string[] = [];
  for (const entry of entries) {
    if (entry.repositoryId === repositoryId) {
      for (const branch of entry.branches) {
        if (!branches.includes(branch)) {
          branches.push(branch);
        }
      }
    }
  }
  return branches;
}

function replaceRepositoryBranches({
  entries,
  repositoryId,
  repoFullName,
  branches,
}: Readonly<{
  entries: readonly RepositoryExcludedBaseBranchesInput[];
  repositoryId: number | string;
  repoFullName: string;
  branches: readonly string[];
}>): RepositoryExcludedBaseBranchesInput[] {
  let replaced = false;
  const next: RepositoryExcludedBaseBranchesInput[] = [];
  for (const entry of mergeDuplicateEntries(entries)) {
    if (entry.repositoryId !== repositoryId) {
      next.push(entry);
    } else if (!replaced) {
      replaced = true;
      if (branches.length > 0) {
        next.push({ repositoryId, repoFullName, branches: [...branches] });
      }
    }
  }
  if (!replaced && branches.length > 0) {
    next.push({ repositoryId, repoFullName, branches: [...branches] });
  }
  return next;
}

/**
 * The handlers that edit the per-repository skipped base branch list. The list
 * is persisted whole, so each edit replaces the stored entry for its repository
 * (by exact typed id) and leaves every other repository's entry alone. Removing
 * a repository's last branch drops its entry instead of writing an empty list.
 */
export function repositoryExcludedBranchesHandlers(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  save: (patch: ConfigPatch) => void
) {
  const set = (
    repositoryId: number | string,
    repoFullName: string,
    branches: readonly string[]
  ) => {
    save({
      repositoryExcludedBaseBranches: replaceRepositoryBranches({
        entries,
        repositoryId,
        repoFullName,
        branches,
      }),
    });
  };

  const add = (repositoryId: number | string, repoFullName: string, branch: string) => {
    const branches = branchesForRepository(entries, repositoryId);
    if (branches.includes(branch)) {
      // Refresh the display name on an existing entry without duplicating the branch.
      set(repositoryId, repoFullName, branches);
      return;
    }
    set(repositoryId, repoFullName, [...branches, branch]);
  };

  const remove = (repositoryId: number | string, repoFullName: string, branch: string) => {
    const branches = branchesForRepository(entries, repositoryId);
    if (!branches.includes(branch)) {
      return;
    }
    set(
      repositoryId,
      repoFullName,
      branches.filter(item => item !== branch)
    );
  };

  return { set, add, remove };
}

/**
 * The repository rows the per-repository skip-branch section shows: the screen's
 * base repositories plus every saved exclusion entry, so an entry stays visible
 * and editable even when its repository is deselected or GitHub is in
 * all-repositories mode. A live provider name wins over the saved display name.
 */
export function mergeOverridableAndExcludedRepositories(
  repositories: readonly RepositoryExclusionTarget[],
  excludedEntries: readonly RepositoryExcludedBaseBranchesInput[],
  providerRepositories: readonly RepositoryExclusionTarget[] = repositories
): RepositoryExclusionTarget[] {
  const providerNames = new Map<number | string, string>();
  for (const repository of providerRepositories) {
    if (!providerNames.has(repository.id)) {
      providerNames.set(repository.id, repository.fullName);
    }
  }
  const withLiveName = (repository: RepositoryExclusionTarget): RepositoryExclusionTarget => {
    const liveName = providerNames.get(repository.id);
    if (liveName === undefined || liveName === repository.fullName) {
      return repository;
    }
    return { ...repository, fullName: liveName };
  };
  const merged = new Map<number | string, RepositoryExclusionTarget>();
  for (const repository of repositories) {
    if (!merged.has(repository.id)) {
      merged.set(repository.id, withLiveName(repository));
    }
  }
  for (const entry of excludedEntries) {
    if (!merged.has(entry.repositoryId)) {
      merged.set(
        entry.repositoryId,
        withLiveName({
          id: entry.repositoryId,
          fullName: entry.repoFullName,
        })
      );
    }
  }
  return [...merged.values()];
}
