import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';

import { type ConfigPatch } from '@/lib/code-reviewer-config';

// Mirrors the server contracts in @kilocode/db/schema-types so the mobile form
// refuses the same inputs the tRPC schemas reject instead of surfacing a save
// failure after the optimistic update.
export const MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH = 255;
export const MAX_EXCLUDED_BASE_BRANCHES = 100;
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;

type BranchNameIssue = 'empty' | 'too-long' | 'whitespace' | 'control';

type BranchExclusionAddResult =
  | { status: 'added'; values: string[] }
  | { status: 'duplicate'; values: string[] }
  | { status: 'invalid'; reason: BranchNameIssue; values: string[] }
  | { status: 'limit'; max: number; values: string[] };

/** The first rule an excluded branch name breaks, matching the server schema order. */
function excludedBranchNameIssue(raw: string): BranchNameIssue | null {
  const value = raw.trim();
  if (value.length === 0) {
    return 'empty';
  }
  if (value.length > MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH) {
    return 'too-long';
  }
  if (/\s/.test(value)) {
    return 'whitespace';
  }
  if (/\p{Cc}/u.test(value)) {
    return 'control';
  }
  return null;
}

/**
 * Applies one branch-name submission to a list. Names trim first, duplicate
 * matches are exact and case-sensitive no-ops, and the list limit matches the
 * server's per-list bound.
 */
export function decideBranchExclusionAdd(
  branches: readonly string[],
  rawValue: string,
  max = MAX_EXCLUDED_BASE_BRANCHES
): BranchExclusionAddResult {
  const values = [...branches];
  const issue = excludedBranchNameIssue(rawValue);
  if (issue !== null) {
    return { status: 'invalid', reason: issue, values };
  }
  const value = rawValue.trim();
  if (branches.includes(value)) {
    return { status: 'duplicate', values };
  }
  if (branches.length >= max) {
    return { status: 'limit', max, values };
  }
  return { status: 'added', values: [...branches, value] };
}

/** Removes one branch name with the same exact, case-sensitive match the server uses. */
export function removeExcludedBranch(branches: readonly string[], branch: string): string[] {
  return branches.filter(candidate => candidate !== branch);
}

type BranchIssueCopyKey =
  | 'codeReviewer.skipBranches.invalidEmpty'
  | 'codeReviewer.skipBranches.invalidTooLong'
  | 'codeReviewer.skipBranches.invalidWhitespace'
  | 'codeReviewer.skipBranches.invalidControl';

/** The copy key for a rejected branch name in the current app language. */
export function excludedBranchIssueKey(issue: BranchNameIssue): BranchIssueCopyKey {
  switch (issue) {
    case 'empty': {
      return 'codeReviewer.skipBranches.invalidEmpty';
    }
    case 'too-long': {
      return 'codeReviewer.skipBranches.invalidTooLong';
    }
    case 'whitespace': {
      return 'codeReviewer.skipBranches.invalidWhitespace';
    }
    case 'control': {
      return 'codeReviewer.skipBranches.invalidControl';
    }
    default: {
      return 'codeReviewer.skipBranches.invalidEmpty';
    }
  }
}

export function repositoryExcludedBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  repositoryId: number | string
): string[] {
  return entries.find(entry => entry.repositoryId === repositoryId)?.branches ?? [];
}

/**
 * Replaces one repository's skip-branch list. An empty list removes the entry
 * so saves never send a repository with zero branches, which the server schema
 * refuses, and sibling entries are returned untouched.
 */
export function setRepositoryExcludedBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  repository: { repositoryId: number | string; repoFullName: string },
  branches: readonly string[]
): RepositoryExcludedBaseBranchesInput[] {
  const { repositoryId, repoFullName } = repository;
  const index = entries.findIndex(entry => entry.repositoryId === repositoryId);
  if (branches.length === 0) {
    return index === -1 ? [...entries] : entries.filter((_, entryIndex) => entryIndex !== index);
  }
  if (branches.length > MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY) {
    return [...entries];
  }
  if (index === -1) {
    if (entries.length >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES) {
      return [...entries];
    }
    return [...entries, { repositoryId, repoFullName, branches: [...branches] }];
  }
  return entries.map((entry, entryIndex) =>
    entryIndex === index ? { ...entry, repoFullName, branches: [...branches] } : entry
  );
}

/**
 * Drops string repository IDs before a personal PATCH. The personal schema
 * only accepts numeric repository IDs; Bitbucket's UUID entries stay on the
 * organization path.
 */
export function toNumericRepositoryExcludedBaseBranches(
  entries: readonly RepositoryExcludedBaseBranchesInput[]
): NumericRepositoryExcludedBaseBranches[] {
  return entries.flatMap(entry =>
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- distinguishing a number id from a string id in a mixed primitive union has no non-typeof narrowing
    typeof entry.repositoryId === 'number' ? [{ ...entry, repositoryId: entry.repositoryId }] : []
  );
}

type NumericRepositoryExcludedBaseBranches = Omit<
  RepositoryExcludedBaseBranchesInput,
  'repositoryId'
> & { repositoryId: number };

type PersonalRepositoryExcludedBaseBranchesPatch = {
  repositoryExcludedBaseBranches?: NumericRepositoryExcludedBaseBranches[];
};

type RepositoryExcludedBaseBranchesPatch = {
  repositoryExcludedBaseBranches?: RepositoryExcludedBaseBranchesInput[];
};

/**
 * Builds the skip-branch patch key for a save: the personal schema accepts only
 * numeric repository IDs, while the organization schema preserves string IDs.
 */
export function repositoryExcludedBaseBranchesPatch(
  entries: RepositoryExcludedBaseBranchesInput[] | undefined,
  personal: true
): PersonalRepositoryExcludedBaseBranchesPatch;
export function repositoryExcludedBaseBranchesPatch(
  entries: RepositoryExcludedBaseBranchesInput[] | undefined,
  personal: false
): RepositoryExcludedBaseBranchesPatch;
export function repositoryExcludedBaseBranchesPatch(
  entries: RepositoryExcludedBaseBranchesInput[] | undefined,
  personal: boolean
): RepositoryExcludedBaseBranchesPatch {
  if (entries === undefined) {
    return {};
  }
  return {
    repositoryExcludedBaseBranches: personal
      ? toNumericRepositoryExcludedBaseBranches(entries)
      : entries,
  };
}

/**
 * The save handler that edits one repository's excluded base branches. An
 * empty list removes the entry so saves never send a zero-branch repository.
 */
export function repositoryExcludedBranchesHandler(
  entries: readonly RepositoryExcludedBaseBranchesInput[],
  save: (patch: ConfigPatch) => void
) {
  return (repository: { id: number | string; fullName: string }, branches: string[]) => {
    save({
      repositoryExcludedBaseBranches: setRepositoryExcludedBranches(
        entries,
        { repositoryId: repository.id, repoFullName: repository.fullName },
        branches
      ),
    });
  };
}
