/**
 * Owner-wide skipped base branch validation, mirroring the persistence schema
 * (`ExcludedBaseBranchNameSchema` and `MAX_EXCLUDED_BASE_BRANCHES`): trim the
 * input, treat blank input and exact case-sensitive duplicates as silent
 * no-ops, reject names over 255 characters or containing whitespace/control
 * characters, and cap the list at 100 entries.
 */
export const MAX_EXCLUDED_BASE_BRANCHES = 100;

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
