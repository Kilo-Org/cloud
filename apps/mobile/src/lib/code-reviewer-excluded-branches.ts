import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';

/**
 * Skipped base branch validation, mirroring the persistence schema
 * (`ExcludedBaseBranchNameSchema`, `MAX_EXCLUDED_BASE_BRANCHES`,
 * `MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY` and
 * `MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES`): trim the input, treat blank input
 * and exact case-sensitive duplicates as silent no-ops, reject names over 255
 * characters or containing whitespace/control characters, and cap each list.
 */
export const MAX_EXCLUDED_BASE_BRANCHES = 100;
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;

const MAX_BRANCH_NAME_LENGTH = 255;

export type ExcludedBranchAddError = 'invalid' | 'limit';

type ExcludedBranchAddDecision =
  | { accepted: true; branch: string }
  /** Blank input or an exact case-sensitive duplicate: clear the field, no error. */
  | { accepted: false; silent: true }
  /** Invalid name or reached cap: keep the text and show `error`. */
  | { accepted: false; silent: false; error: ExcludedBranchAddError };

export function decideGlobalExcludedBranchAdd(input: {
  value: string;
  existingBranches: readonly string[];
}): ExcludedBranchAddDecision {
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
  if (input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  return { accepted: true, branch };
}

export function decideRepositoryExcludedBranchAdd(input: {
  value: string;
  existingBranches: readonly string[];
}): ExcludedBranchAddDecision {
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
  if (input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY) {
    return { accepted: false, silent: false, error: 'limit' };
  }
  return { accepted: true, branch };
}

/** Branches skipped for one repository, matched by exact typed repository id. */
export function repositoryExcludedBranchesForRepository(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  repositoryId: number | string
): string[] {
  const entry = entries.find(item => item.repositoryId === repositoryId);
  return entry ? [...entry.branches] : [];
}

/**
 * Replaces one repository's skipped branch entry while preserving every other
 * repository. Matching is by exact typed id (`17` and `"17"` are distinct).
 * Clearing every branch removes the entry instead of storing an empty list.
 */
export function upsertRepositoryExcludedBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  update: RepositoryExcludedBaseBranchesInput
): RepositoryExcludedBaseBranchesInput[] {
  const index = entries.findIndex(entry => entry.repositoryId === update.repositoryId);
  if (update.branches.length === 0) {
    return entries.filter(entry => entry.repositoryId !== update.repositoryId);
  }
  const nextEntry = { ...update, branches: [...update.branches] };
  if (index === -1) {
    if (entries.length >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES) {
      return [...entries];
    }
    return [...entries, nextEntry];
  }
  return entries.map((entry, entryIndex) => (entryIndex === index ? nextEntry : entry));
}
