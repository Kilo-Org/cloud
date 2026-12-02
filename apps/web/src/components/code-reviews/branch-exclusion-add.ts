import {
  ExcludedBaseBranchNameSchema,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
} from '@kilocode/db/schema-types';

export type BranchExclusionAddScope = 'global' | 'repository';

export type BranchExclusionAddInput = {
  /** Raw text from the field. */
  value: string;
  scope: BranchExclusionAddScope;
  /** Branches already excluded in this field's list. */
  existingBranches: readonly string[];
  /** True when accepting would create a new repository entry (its first branch). */
  createsRepositoryEntry?: boolean;
  /** Number of repository entries currently configured. */
  repositoryEntryCount: number;
};

export type BranchExclusionAddDecision =
  | { accepted: true; branch: string }
  /** Blank input or a duplicate: no change and no error. */
  | { accepted: false; silent: true }
  /** Invalid name or a reached limit: keep the text and show `error`. */
  | { accepted: false; silent: false; error: string };

/**
 * The one add decision for a target-branch field: the owner-wide list, a new repository entry and
 * an existing repository entry all validate and cap here, for both the Enter key and the Add
 * button. Validation uses the same schema storage enforces, and the accepted branch is its trimmed
 * output. A duplicate stays a silent no-op. An invalid name or a reached limit keeps the text and
 * returns a field error.
 */
export function decideBranchExclusionAdd(
  input: BranchExclusionAddInput
): BranchExclusionAddDecision {
  if (input.value.trim() === '') return { accepted: false, silent: true };

  const parsed = ExcludedBaseBranchNameSchema.safeParse(input.value);
  if (!parsed.success) {
    return {
      accepted: false,
      silent: false,
      error: 'Use a branch name of 1-255 characters with no whitespace or control characters.',
    };
  }
  const branch = parsed.data;

  if (input.existingBranches.includes(branch)) return { accepted: false, silent: true };

  if (
    input.createsRepositoryEntry &&
    input.repositoryEntryCount >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES
  ) {
    return {
      accepted: false,
      silent: false,
      error: `At most ${MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES} repositories can be configured.`,
    };
  }

  if (input.scope === 'global' && input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES) {
    return {
      accepted: false,
      silent: false,
      error: `At most ${MAX_EXCLUDED_BASE_BRANCHES} target branches can be excluded for all repositories.`,
    };
  }

  if (
    input.scope === 'repository' &&
    input.existingBranches.length >= MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY
  ) {
    return {
      accepted: false,
      silent: false,
      error: `At most ${MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY} target branches can be excluded for one repository.`,
    };
  }

  return { accepted: true, branch };
}
