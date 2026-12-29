import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';

/** Mirrors the backend storage caps without importing `@kilocode/db`. */
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;
export const MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH = 255;

type RepositoryExcludedBranchesUpdate = Readonly<{
  repositoryId: number | string;
  repoFullName: string;
  branches: readonly string[];
}>;

export type BranchExclusionAddValidation =
  | { ok: true; branch: string }
  | {
      ok: false;
      reason: 'blank' | 'invalid' | 'duplicate' | 'branch-limit' | 'repository-limit';
    };

/**
 * Finds the stored exclusion entry for a repository. Matching is strict on
 * both value and type: numeric `17` and string `"17"` are different
 * repositories, matching the backend write contract.
 */
export function findRepositoryExcludedBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[] | undefined,
  repositoryId: number | string
): RepositoryExcludedBaseBranchesInput | undefined {
  return entries?.find(entry => entry.repositoryId === repositoryId);
}

/** Exact, order-sensitive equality for a repository's skipped branch list. */
export function branchListsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((branch, index) => branch === right[index]);
}

/**
 * Validates one branch name added to a repository's skipped base branches.
 * The accepted branch is trimmed; blank input, names longer than 255
 * characters, internal whitespace, Unicode control characters, duplicates
 * (case-sensitive), and the per-repository/repository-entry storage caps are
 * rejected with a reason the caller maps to its own copy.
 */
export function validateBranchExclusionAdd(
  existingBranches: readonly string[],
  rawValue: string,
  options: Readonly<{
    createsRepositoryEntry?: boolean;
    repositoryEntryCount?: number;
  }> = {}
): BranchExclusionAddValidation {
  const branch = rawValue.trim();
  if (branch === '') {
    return { ok: false, reason: 'blank' };
  }
  if (
    branch.length > MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH ||
    /\s/.test(branch) ||
    /\p{Cc}/u.test(branch)
  ) {
    return { ok: false, reason: 'invalid' };
  }
  if (existingBranches.includes(branch)) {
    return { ok: false, reason: 'duplicate' };
  }
  if (existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY) {
    return { ok: false, reason: 'branch-limit' };
  }
  if (
    options.createsRepositoryEntry === true &&
    (options.repositoryEntryCount ?? 0) >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES
  ) {
    return { ok: false, reason: 'repository-limit' };
  }
  return { ok: true, branch };
}

/**
 * Replaces one repository's skipped base branches in the stored list while
 * preserving every other entry. An emptied branch list removes the entry
 * entirely — the backend schema requires at least one branch per entry.
 */
export function mergeRepositoryExcludedBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  update: RepositoryExcludedBranchesUpdate
): RepositoryExcludedBaseBranchesInput[] {
  const merged: RepositoryExcludedBaseBranchesInput[] = [];
  let replaced = false;
  for (const entry of entries) {
    if (entry.repositoryId === update.repositoryId) {
      replaced = true;
      if (update.branches.length > 0) {
        merged.push({
          repositoryId: update.repositoryId,
          repoFullName: update.repoFullName,
          branches: [...update.branches],
        });
      }
    } else {
      merged.push(entry);
    }
  }
  if (!replaced && update.branches.length > 0) {
    merged.push({
      repositoryId: update.repositoryId,
      repoFullName: update.repoFullName,
      branches: [...update.branches],
    });
  }
  return merged;
}
