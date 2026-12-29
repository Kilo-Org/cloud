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

/**
 * Collapses duplicate stored entries for one repository into a single entry,
 * unioning their branches. Matching is by exact typed id (`17` and `"17"` are
 * distinct); branch names are compared exactly, like the review matcher.
 */
function mergeRepositoryExcludedBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[]
): RepositoryExcludedBaseBranchesInput[] {
  const merged = new Map<number | string, RepositoryExcludedBaseBranchesInput>();
  for (const entry of entries) {
    const current = merged.get(entry.repositoryId);
    if (!current) {
      merged.set(entry.repositoryId, {
        ...entry,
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
  return [...merged.values()];
}

/** Branches skipped for one repository, matched by exact typed repository id. */
export function repositoryExcludedBranchesForRepository(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  repositoryId: number | string
): string[] {
  const merged = mergeRepositoryExcludedBranches(entries);
  const entry = merged.find(item => item.repositoryId === repositoryId);
  return entry ? [...entry.branches] : [];
}

type UpsertRepositoryExcludedBranchesResult = {
  entries: RepositoryExcludedBaseBranchesInput[];
  limitReached: boolean;
};

/**
 * Replaces one repository's skipped branch entry while preserving every other
 * repository. Duplicate stored entries are collapsed first so the result is
 * always valid for the PATCH input schema. Matching is by exact typed id (`17`
 * and `"17"` are distinct). Clearing every branch removes the entry instead of
 * storing an empty list. Adding a repository at the entry cap returns the
 * merged entries with `limitReached: true` so callers can surface the limit.
 */
export function upsertRepositoryExcludedBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  update: RepositoryExcludedBaseBranchesInput
): UpsertRepositoryExcludedBranchesResult {
  const merged = mergeRepositoryExcludedBranches(entries);
  const index = merged.findIndex(entry => entry.repositoryId === update.repositoryId);
  if (update.branches.length === 0) {
    return {
      entries: merged.filter(entry => entry.repositoryId !== update.repositoryId),
      limitReached: false,
    };
  }
  const nextEntry = { ...update, branches: [...update.branches] };
  if (index === -1) {
    if (merged.length >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES) {
      return { entries: merged, limitReached: true };
    }
    return { entries: [...merged, nextEntry], limitReached: false };
  }
  return {
    entries: merged.map((entry, entryIndex) => (entryIndex === index ? nextEntry : entry)),
    limitReached: false,
  };
}
